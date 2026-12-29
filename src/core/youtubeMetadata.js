const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { performance } = require('perf_hooks');
const { ytDlpPath } = require('./binaries');
const { observeYtDlp } = require('./ytDlpTiming');
const { NOOP_TRACE } = require('../services/perfService');
const { isChannelId } = require('./profileLinks');
const { noteRejection, readSession } = require('./youtubeSession');

function hasCookiesFile() {
  const cookiesPath = path.join(process.cwd(), 'cookies.txt');
  return fs.existsSync(cookiesPath) && fs.statSync(cookiesPath).size > 0;
}

function classifyMetadataError(error) {
  const text = `${error?.message || ''}\n${error?.stderrData || ''}`.toLowerCase();
  if (/http error 403|403 forbidden|forbidden/.test(text)) return 'access-denied';
  if (/http error 429|too many requests|rate.?limit/.test(text)) return 'rate-limited';
  if (/private video|members-only|age.restricted|sign in to confirm/.test(text)) {
    return 'restricted';
  }
  if (/timed out|temporary failure|connection reset|network is unreachable|failed to resolve/.test(text)) {
    return 'network';
  }
  if (/no alternative results|no video/.test(text)) return 'no-results';
  return 'unknown';
}

function extractYouTubeVideoId(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const input = /^https?:\/\//i.test(value) ? value : `https://${value}`;
    const url = new URL(input);
    const hostname = url.hostname.toLowerCase().replace(/^www\./, '');
    let candidate = null;

    if (hostname === 'youtu.be') {
      candidate = url.pathname.split('/').filter(Boolean)[0];
    } else if (hostname === 'youtube.com' || hostname.endsWith('.youtube.com')) {
      candidate = url.searchParams.get('v');
      if (!candidate) {
        const parts = url.pathname.split('/').filter(Boolean);
        if (['shorts', 'embed', 'live'].includes(parts[0])) candidate = parts[1];
      }
    }

    return /^[A-Za-z0-9_-]{11}$/.test(candidate || '') ? candidate : null;
  } catch {
    return null;
  }
}

// 'video' or 'playlist' when the link alone decides it, or null when YouTube has to be asked:
// a video opened from a list or mix, a channel, a private list, or any other kind of page.
function classifyYouTubeUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    const hostname = url.hostname.toLowerCase().replace(/^(?:www|m|music)\./, '');
    const isWatchPage = hostname === 'youtube.com' && url.pathname === '/watch';
    if (hostname !== 'youtube.com' && hostname !== 'youtu.be') return null;
    if (hostname === 'youtube.com' && url.pathname === '/playlist') {
      const list = url.searchParams.get('list') || '';
      return !url.searchParams.has('v') && /^(?:PL|OLAK5uy_)[\w-]{10,}$/.test(list)
        ? 'playlist'
        : null;
    }
    if (url.searchParams.has('list') || !extractYouTubeVideoId(value)) return null;
    return url.searchParams.has('v') && !isWatchPage ? null : 'video';
  } catch {
    return null;
  }
}

// The canonical link of the playlist an address names, or null. A video opened from somebody's
// playlist or album counts, as it does for playback; one opened from an endless mix does not.
function extractYouTubePlaylistUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    const hostname = url.hostname.toLowerCase().replace(/^(?:www|m|music)\./, '');
    if (hostname !== 'youtube.com' && hostname !== 'youtu.be') return null;
    const list = url.searchParams.get('list') || '';
    if (!/^[\w-]{2,}$/.test(list)) return null;
    const isListPage = hostname === 'youtube.com' && url.pathname === '/playlist';
    if (!isListPage && !/^(?:PL|OLAK5uy_)[\w-]{10,}$/.test(list)) return null;
    return `https://www.youtube.com/playlist?list=${list}`;
  } catch {
    return null;
  }
}

function readMetadataResult(output) {
  const [line] = output.trim().split('\n');
  if (!line) throw new Error('YouTube returned no video.');
  return JSON.parse(line);
}

// yt-dlp's description of a video in the shape the play pipeline uses.
function describeVideo(json) {
  return {
    id: json.title,
    title: json.id,

    url: json.webpage_url || `https://www.youtube.com/watch?v=${json.id}`,
    duration: json.duration || null,

    realId: json.id,
    realTitle: json.title,
    artist: json.artist || json.creator || null,
    uploader: json.uploader || json.channel || null,
    // uploader_id is a handle nowadays; only channel_id identifies the channel.
    uploaderId: isChannelId(json.channel_id) ? json.channel_id : null,
    uploaderUrl: json.channel_url || json.uploader_url || null,
    album: json.album || null,
    thumbnail: json.thumbnail || null
  };
}

function fetchMetadata(
  input,
  { useCookies, trace = NOOP_TRACE, attempt = 1 } = {}
) {
  const details = { process: 'metadata', attempt };
  return new Promise((resolve, reject) => {
    const cookiesPath = path.join(process.cwd(), 'cookies.txt');
    const hasCookies = trace.measure('filesystem', hasCookiesFile, null, {
      op: 'check-cookies',
      ...details
    });
    const args = ['--no-playlist', '--dump-json', '--encoding', 'utf-8', '--js-runtimes', 'node'];

    const shouldUseCookies = useCookies ?? process.env.USE_COOKIES === 'true';
    if (shouldUseCookies && hasCookies) {
      args.push('--cookies', cookiesPath);
    }

    args.push(input);
    trace.countRequest();

    const proc = observeYtDlp(trace, details, () =>
      spawn(ytDlpPath, args, {
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
      })
    );

    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');

    let out = '';
    let err = '';

    proc.stdout.on('data', (d) => (out += d));
    proc.stderr.on('data', (d) => (err += d));

    proc.on('error', reject);

    proc.on('close', (code) => {
      if (code !== 0) {
        const error = new Error(`yt-dlp exited ${code}\n${err}`);
        error.code = code;
        error.stderrData = err;
        error.stdoutData = out;
        reject(error);
        return;
      }

      try {
        const json = trace.measure(
          'metadata_parse',
          () => readMetadataResult(out),
          null,
          details
        );

        resolve(describeVideo(json));
      } catch (e) {
        reject(e);
      }
    });
  });
}

async function callAttemptCallback(callback, attempt) {
  if (!callback) return;
  try {
    await callback(attempt);
  } catch (error) {
    console.warn('[Metadata Recovery] Attempt callback failed:', error.message);
  }
}

async function fetchMetadataWithFallback(
  input,
  {
    onAttempt,
    fetcher = fetchMetadata,
    session = readSession(),
    cookiesAvailable = session.usable,
    // Leaves a provider limit to the caller instead of asking again with the account.
    stopAtProviderLimit = false,
    trace = NOOP_TRACE
  } = {}
) {
  const cookieModes = cookiesAvailable ? [false, true] : [false];
  const attempts = [];
  let lastError = null;

  for (const useCookies of cookieModes) {
    const started = performance.now();
    try {
      const metadata = await fetcher(input, {
        useCookies,
        trace,
        attempt: attempts.length + 1
      });
      const attempt = {
        useCookies,
        success: true,
        durationMs: performance.now() - started
      };
      attempts.push(attempt);
      await callAttemptCallback(onAttempt, attempt);
      return {
        metadata,
        attempts,
        usedCookieFallback: useCookies
      };
    } catch (error) {
      lastError = error;
      if (useCookies) noteRejection(session, error.stderrData || '');
      const attempt = {
        useCookies,
        success: false,
        durationMs: performance.now() - started,
        classification: classifyMetadataError(error),
        error
      };
      attempts.push(attempt);
      await callAttemptCallback(onAttempt, attempt);
      const limited = attempt.classification === 'rate-limited' || /not a bot/i.test(error.message);
      if (stopAtProviderLimit && limited) break;
    }
  }

  lastError.metadataAttempts = attempts;
  lastError.usedCookieFallback = attempts.some((attempt) => attempt.useCookies);
  throw lastError;
}

module.exports = {
  classifyMetadataError,
  classifyYouTubeUrl,
  describeVideo,
  extractYouTubePlaylistUrl,
  extractYouTubeVideoId,
  fetchMetadata,
  fetchMetadataWithFallback,
  hasCookiesFile,
  readMetadataResult
};
