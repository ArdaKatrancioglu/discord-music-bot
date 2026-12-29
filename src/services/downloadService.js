const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { performance } = require('perf_hooks');
const { resolveBinary, ffmpegPath, ytDlpPath } = require('../core/binaries');
const { musicDir } = require('../core/musicIndex');
const { MEDIA_FILE_PATTERN } = require('../core/libraryPaths');
const { observeYtDlp } = require('../core/ytDlpTiming');
const { describeVideo } = require('../core/youtubeMetadata');
const { noteRejection, readSession, reportSession } = require('../core/youtubeSession');
const { NOOP_TRACE } = require('./perfService');

const AUDIO_ONLY_FORMAT = 'bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio';
const ANY_AUDIO_FORMAT = 'bestaudio*/best*[acodec!=none]/best';
const LOW_BANDWIDTH_AUDIO_FORMAT = 'worstaudio*/worst*[acodec!=none]/worst';

// yt-dlp prints this line once a format is chosen, before the audio transfer begins. It contains
// only the fields describeVideo() reads, so no signed media URLs.
const METADATA_LINE = /^\[bot-metadata\] (.*)\r?\n/m;
const METADATA_TEMPLATE =
  'before_dl:[bot-metadata] %(.{id,title,webpage_url,duration,artist,creator,uploader,channel,' +
  'channel_id,channel_url,uploader_url,album,thumbnail})j';
// Stands in for the title in the filename until the title is known.
const INCOMING = 'incoming';

const DOWNLOAD_STRATEGIES = {
  preferredAudio: {
    name: 'preferred audio-only format',
    format: AUDIO_ONLY_FORMAT
  },
  anyAudio: {
    name: 'any available format containing audio',
    format: ANY_AUDIO_FORMAT
  },
  ytDlpDefault: {
    name: 'yt-dlp automatic format selection',
    format: null
  },
  alternateClient: {
    name: 'alternate YouTube clients with any audio',
    format: ANY_AUDIO_FORMAT,
    alternateClients: true
  },
  alternateLowBandwidth: {
    name: 'alternate YouTube clients with low-bandwidth audio',
    format: LOW_BANDWIDTH_AUDIO_FORMAT,
    alternateClients: true
  }
};

const DOWNLOAD_STRATEGY_ORDER = [
  'preferredAudio',
  'anyAudio',
  'alternateClient',
  'alternateLowBandwidth',
  'ytDlpDefault'
];

function buildExtractorArg() {
  // Local runs reach the published Docker port through loopback. Docker Compose
  // overrides this with http://bgutil-pot:4416 for container-to-container traffic.
  const baseUrl = process.env.BGUTIL_BASE_URL || 'http://127.0.0.1:4416';
  return `youtubepot-bgutilhttp:base_url=${baseUrl}`;
}

function buildExtractorArgs(alternateClients = false) {
  const args = [buildExtractorArg()];
  if (alternateClients) {
    args.push('youtube:player_client=default,mweb,web_safari,tv_downgraded,web_embedded');
  }
  return args;
}

function classifyDownloadError(error) {
  const text = `${error?.stderrData || ''}\n${error?.stdoutData || ''}`.toLowerCase();
  if (/requested format is not available|no video formats found/.test(text)) {
    return 'format-unavailable';
  }
  if (/http error 403|403 forbidden|forbidden/.test(text)) return 'access-denied';
  if (/http error 429|too many requests|rate.?limit/.test(text)) return 'rate-limited';
  if (/private video|members-only|age.restricted|sign in to confirm/.test(text)) {
    return 'restricted';
  }
  if (/no space left on device|disk quota exceeded/.test(text)) return 'storage';
  if (
    /timed out|temporary failure|connection reset|network is unreachable|failed to resolve/.test(
      text
    )
  ) {
    return 'network';
  }
  return 'unknown';
}

function diagnoseDownloadError(error) {
  const output = `${error?.stderrData || ''}\n${error?.stdoutData || ''}`;
  const details = [];

  if (/unable to download video data:.*403|http error 403|403 forbidden/i.test(output)) {
    details.push(
      'YouTube metadata was retrieved, but its media CDN rejected the audio-data request.'
    );

    const format = output.match(/Downloading \d+ format\(s\):\s*([^\r\n]+)/i)?.[1];
    if (format) details.push(`Rejected format: ${format.trim()}.`);

    const clients = [...output.matchAll(/Downloading ([^\r\n]+?) player API JSON/gi)].map((match) =>
      match[1].trim()
    );
    if (clients.length) details.push(`Player client(s): ${[...new Set(clients)].join(', ')}.`);

    if (/android vr player API JSON/i.test(output)) {
      details.push(
        'Likely cause: the Android VR client produced a media URL without a valid PO token, or YouTube rejected the token/IP/client combination.'
      );
    } else {
      details.push(
        'Likely causes: missing/invalid PO token, token and IP/client mismatch, an expired signed media URL, or YouTube blocking the current IP.'
      );
    }
    details.push(
      'YouTube returns only “Forbidden” here, so the exact server-side rule cannot be known from the HTTP response.'
    );
  }

  return details;
}

function recoveryStrategiesFor(error) {
  switch (classifyDownloadError(error)) {
  case 'format-unavailable':
    return [
      DOWNLOAD_STRATEGIES.anyAudio,
      DOWNLOAD_STRATEGIES.ytDlpDefault,
      DOWNLOAD_STRATEGIES.alternateClient,
      DOWNLOAD_STRATEGIES.alternateLowBandwidth
    ];
  case 'access-denied':
    return [
      DOWNLOAD_STRATEGIES.alternateClient,
      DOWNLOAD_STRATEGIES.alternateLowBandwidth,
      DOWNLOAD_STRATEGIES.ytDlpDefault
    ];
  case 'network':
  case 'unknown':
    return [
      DOWNLOAD_STRATEGIES.anyAudio,
      DOWNLOAD_STRATEGIES.alternateClient,
      DOWNLOAD_STRATEGIES.ytDlpDefault
    ];
  default:
    return [];
  }
}

function runYtDlpDownload({
  url,
  filenameTemplate,
  format,
  useAria2c = false,
  alternateClients = false,
  outputDir = musicDir,
  useCookies,
  onMetadata,
  trace = NOOP_TRACE,
  attempt = 1
}) {
  const details = { process: 'download', attempt };
  return new Promise((resolve, reject) => {
    const cookiesPath = path.join(process.cwd(), 'cookies.txt');
    const hasCookies = trace.measure(
      'filesystem',
      () => fs.existsSync(cookiesPath) && fs.statSync(cookiesPath).size > 0,
      null,
      { op: 'check-cookies', ...details }
    );

    const dlArgs = [
      '--newline',
      '--verbose',
      '--ffmpeg-location',
      path.dirname(ffmpegPath) || ffmpegPath,
      '--no-playlist',
      '--force-ipv4',
      '--retries',
      '3',
      '--fragment-retries',
      '3',
      '--retry-sleep',
      '1',
      '--js-runtimes',
      'node'
    ];

    for (const extractorArg of buildExtractorArgs(alternateClients)) {
      dlArgs.push('--extractor-args', extractorArg);
    }

    if (format) dlArgs.push('-f', format);
    // --print alone would silence the progress messages.
    if (onMetadata) dlArgs.push('--no-quiet', '--print', METADATA_TEMPLATE);
    dlArgs.push('-o', path.join(outputDir, filenameTemplate), url);

    // Keep cookies disabled by default while using POT provider.
    // Enable only if you specifically need age/private/login-restricted videos.
    const shouldUseCookies = useCookies ?? process.env.USE_COOKIES === 'true';
    if (shouldUseCookies && hasCookies) {
      dlArgs.push('--cookies', cookiesPath);
    }

    if (useAria2c && resolveBinary('aria2c')) {
      dlArgs.splice(1, 0, '--downloader', 'aria2c', '--downloader-args', 'aria2c:-x 8 -k 1M');
    }

    const dl = observeYtDlp(trace, details, () =>
      spawn(ytDlpPath, dlArgs, {
        stdio: ['ignore', 'pipe', 'pipe']
      })
    );

    let stderrData = '';
    let stdoutData = '';
    let metadataPending = Boolean(onMetadata);

    dl.stdout.on('data', (data) => {
      stdoutData += data.toString();
      const line = metadataPending && METADATA_LINE.exec(stdoutData);
      if (!line) return;
      metadataPending = false;
      // Error messages are searched for in this output; a song title must not look like one.
      stdoutData = stdoutData.replace(line[0], () => '');
      try {
        onMetadata(describeVideo(JSON.parse(line[1])));
      } catch (error) {
        console.warn('[Download] Could not use the metadata of the download:', error?.message);
      }
    });

    dl.stderr.on('data', (data) => {
      stderrData += data.toString();
    });

    dl.on('close', (code) => {
      if (code === 0) {
        resolve({
          stdoutData,
          stderrData
        });
      } else {
        reject({
          code,
          stderrData,
          stdoutData,
          format
        });
      }
    });

    dl.on('error', (error) => {
      reject({
        code: -1,
        stderrData: error.message || '',
        stdoutData,
        format
      });
    });
  });
}

function findDownloadedFile({ id, titleSan }) {
  const files = fs.readdirSync(musicDir);
  return files.find(
    (file) =>
      file.startsWith(`${id}_${titleSan}.`) &&
      MEDIA_FILE_PATTERN.test(file) &&
      fs.statSync(path.join(musicDir, file)).size > 0
  );
}

function removeIncoming(id) {
  for (const file of fs.readdirSync(musicDir)) {
    if (file.startsWith(`${id}_${INCOMING}.`)) fs.rmSync(path.join(musicDir, file), { force: true });
  }
}

// Signed media URLs and tokens can belong to the account, so they must not reach the log.
function redact(output) {
  return String(output || '')
    .replace(/(https?:\/\/[^/\s"'?]+)[^\s"']*/g, (url, host) =>
      /^https:\/\/(?:www|music)\.youtube\.com\/watch\?v=[\w-]{11}$/.test(url) ? url : `${host}/…`
    )
    .replace(/((?:PO Token|Data Sync ID|Visitor Data|Visitor ID)[^:\n]*: ).*/gi, '$1…');
}

function summarizeAttempt(strategy, error, extra = {}) {
  const stderrLines = String(error.stderrData || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const stdoutLines = String(error.stdoutData || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const errorLine = [...stderrLines]
    .reverse()
    .find((line) => /(?:^|\b)(?:error|fatal)(?:\b|:)/i.test(line));
  const finalLine = errorLine || stderrLines.at(-1) || stdoutLines.at(-1);

  return {
    strategy: strategy.name,
    classification: classifyDownloadError(error),
    code: error.code,
    message: redact(finalLine) || `yt-dlp exited with code ${error.code}`,
    details: diagnoseDownloadError(error),
    ...extra
  };
}

// USE_COOKIES=true tries the account before the anonymous download of each strategy.
function buildDownloadAttemptPlan({
  cookiesAvailable = readSession().usable,
  accountFirst = process.env.USE_COOKIES === 'true'
} = {}) {
  const cookieModes = cookiesAvailable ? [accountFirst, !accountFirst] : [false];
  return DOWNLOAD_STRATEGY_ORDER.flatMap((strategyKey) =>
    cookieModes.map((useCookies) => ({
      strategyKey,
      strategy: DOWNLOAD_STRATEGIES[strategyKey],
      useCookies
    }))
  );
}

// What yt-dlp chose and how long it had to wait for an ad. Contains no URLs.
function describeDownload({ stdoutData, stderrData }) {
  const output = `${stdoutData}\n${stderrData}`;
  const wait = output.match(/Sleeping ([\d.]+) seconds as required by the site/);
  return {
    format: output.match(/Downloading \d+ format\(s\): ([\w.+-]+)/)?.[1] || null,
    requiredWaitMs: wait ? Number(wait[1]) * 1000 : 0,
    premium: /Detected YouTube Premium subscription/.test(output)
  };
}

// YouTube limits this server or takes it for a bot, whichever video is requested.
function isProviderLimit(error, classification) {
  return classification === 'rate-limited' || /not a bot/i.test(error?.stderrData || '');
}

// How long the provider asked to wait, as seconds or a date, or 0 when it did not say.
function parseRetryAfter(output, now = Date.now()) {
  const value = /retry-after['"]?\s*[:=]\s*['"]?([^'"\r\n]+)/i.exec(output || '')?.[1].trim();
  if (!value) return 0;
  if (/^\d+/.test(value)) return Number.parseInt(value, 10) * 1000;
  return Math.max(0, Date.parse(value) - now) || 0;
}

async function callAttemptCallback(callback, payload) {
  if (!callback) return;
  try {
    await callback(payload);
  } catch (error) {
    console.warn('[Download Recovery] Attempt callback failed:', error.message);
  }
}

// Runs in progress, by video ID. Requests for the same video share one.
const activeDownloads = new Map();

// Downloads a video under the given title. With `onMetadata` instead of a title, the first run also
// reports the video's metadata before the audio transfer, and the callback returns the title for
// the filename. When that run ends without metadata, the error has `withoutMetadata` set and the
// video has to be looked up separately; no other strategy is tried until then.
// `background` marks work nobody listens to yet: it stops at the first sign of a provider limit,
// whatever USE_COOKIES says, and leaves the pause and the retry to its caller.
async function downloadTrack(options) {
  if (options.background) return shareDownload(options);
  foregroundDownloads++;
  try {
    return await shareDownload(options);
  } finally {
    foregroundDownloads--;
    for (const listener of foregroundListeners) listener();
  }
}

// Playback downloads in progress. Background work gives way to them.
let foregroundDownloads = 0;
const foregroundListeners = new Set();
const foregroundDownloadCount = () => foregroundDownloads;
const onForegroundDownloadEnd = (listener) => foregroundListeners.add(listener);

async function shareDownload(options) {
  const { id, onMetadata, background = false } = options;
  const active = activeDownloads.get(id);
  if (!active) {
    const run = {
      metadata: null,
      listeners: [],
      reportsMetadata: Boolean(onMetadata),
      background
    };
    const report = (metadata) => {
      const titleSan = onMetadata(metadata);
      run.metadata = metadata;
      for (const listener of run.listeners) listener(metadata);
      return titleSan;
    };
    run.result = runDownloadPlan({ ...options, onMetadata: onMetadata && report });
    activeDownloads.set(id, run);
    try {
      return await run.result;
    } finally {
      activeDownloads.delete(id);
    }
  }

  if (onMetadata && !active.reportsMetadata) {
    await active.result.catch(() => {});
    throw { code: 0, withoutMetadata: true, stderrData: 'Shared a download without metadata.' };
  }
  if (onMetadata) {
    if (active.metadata) onMetadata(active.metadata);
    else active.listeners.push(onMetadata);
  }
  try {
    return await active.result;
  } catch (error) {
    // A background run gives up earlier than playback would.
    if (active.background && !background) return shareDownload(options);
    // This request knows the title already, so it can continue where the other one gave up.
    if (onMetadata || !error.withoutMetadata || error.providerLimit) throw error;
    return shareDownload(options);
  }
}

async function runDownloadPlan({
  id,
  titleSan,
  url,
  filenameTemplate,
  onRetry,
  onAttempt,
  onMetadata,
  background = false,
  trace = NOOP_TRACE
}) {
  const attempts = [];
  const attemptHistory = [];
  const accountFirst = process.env.USE_COOKIES === 'true';
  const session = readSession();
  if (accountFirst) reportSession(session);
  const plan = buildDownloadAttemptPlan({ cookiesAvailable: session.usable, accountFirst });
  let sessionRejected = false;
  let providerLimit = false;
  let retryAfterMs = 0;
  let fallbackReason = accountFirst && !session.usable ? `cookies-${session.reason}` : null;
  let lastError = null;
  let successfulAttempt = null;
  let titleKnown = !onMetadata;
  // The leftovers of an interrupted run could be in another format.
  if (!titleKnown) removeIncoming(id);

  for (let index = 0; index < plan.length; index++) {
    const { strategyKey, strategy, useCookies } = plan[index];
    if (useCookies && sessionRejected) continue;
    const auth = useCookies ? 'account' : 'anonymous';
    const started = performance.now();
    const details = { process: 'download', attempt: index + 1 };
    const incoming = !titleKnown;

    try {
      const output = await runYtDlpDownload({
        trace,
        attempt: index + 1,
        url,
        filenameTemplate: incoming ? `${id}_${INCOMING}.%(ext)s` : filenameTemplate,
        onMetadata:
          incoming &&
          ((metadata) => {
            if (metadata.realId !== id) throw new Error('metadata of another video');
            titleSan = onMetadata(metadata);
            filenameTemplate = `${id}_${titleSan}.%(ext)s`;
            titleKnown = true;
          }),
        format: strategy.format,
        alternateClients: strategy.alternateClients,
        useCookies,
        useAria2c:
          strategy !== DOWNLOAD_STRATEGIES.preferredAudio &&
          process.env.USE_ARIA2C_FOR_VIDEO_FALLBACK === 'true'
      });
      const file = trace.measure(
        'filesystem',
        () => {
          if (!incoming) return findDownloadedFile({ id, titleSan });
          const found = titleKnown && findDownloadedFile({ id, titleSan: INCOMING });
          if (!found) return null;
          const named = `${id}_${titleSan}${path.extname(found)}`;
          fs.renameSync(path.join(musicDir, found), path.join(musicDir, named));
          return named;
        },
        (found) => ({ found: Boolean(found) }),
        { op: 'find-output', ...details }
      );
      if (!file) {
        throw {
          code: 0,
          stderrData: 'yt-dlp exited successfully but no playable output file was found.',
          stdoutData: '',
          format: strategy.format
        };
      }
      const bytes = trace.measure(
        'filesystem',
        () => fs.statSync(path.join(musicDir, file)).size,
        (size) => ({ bytes: size }),
        { op: 'stat-output', ...details }
      );
      // YouTube can refuse the account and still serve the video, which is then anonymous.
      const refused = useCookies && noteRejection(session, output.stderrData);
      if (refused) {
        fallbackReason = 'cookies-rejected';
        if (accountFirst) reportSession({ usable: false, reason: 'rejected' });
      }
      successfulAttempt = {
        strategyKey,
        strategy: strategy.name,
        useCookies: useCookies && !refused,
        success: true,
        durationMs: performance.now() - started,
        bytes,
        fallbackReason,
        ...describeDownload(output)
      };
      attemptHistory.push(successfulAttempt);
      console.log(
        `[Download] auth=${successfulAttempt.useCookies ? 'account' : 'anonymous'}` +
          ` premium=${successfulAttempt.premium}` +
          ` format=${successfulAttempt.format || 'unknown'}` +
          ` required_wait=${(successfulAttempt.requiredWaitMs / 1000).toFixed(1)}s` +
          ` duration=${(successfulAttempt.durationMs / 1000).toFixed(1)}s` +
          ` fallback=${fallbackReason || 'none'} track=${id}`
      );
      await callAttemptCallback(onAttempt, successfulAttempt);
      lastError = null;
      break;
    } catch (error) {
      lastError = error;
      const attempt = summarizeAttempt(strategy, error, {
        strategyKey,
        useCookies,
        success: false,
        durationMs: performance.now() - started,
        fallbackReason
      });
      if (useCookies && noteRejection(session, error.stderrData || '')) {
        sessionRejected = true;
        attempt.classification = 'cookies-rejected';
        if (accountFirst) reportSession({ usable: false, reason: 'rejected' });
      }
      fallbackReason = attempt.classification;
      attempts.push(attempt);
      attemptHistory.push(attempt);
      if (incoming) removeIncoming(id);
      await callAttemptCallback(onAttempt, attempt);
      console.warn(
        `[Download Recovery] ${attempt.strategy} (${auth}) failed (${attempt.classification}, code ${attempt.code}): ${attempt.message}`
      );
      if (attempt.details.length) {
        console.warn('[Download Recovery] Diagnosis:\n- ' + attempt.details.join('\n- '));
      }
      if (error.stderrData?.trim()) {
        console.warn('[Download Recovery] yt-dlp stderr:\n' + redact(error.stderrData).trim());
      }
      if (error.stdoutData?.trim()) {
        console.warn('[Download Recovery] yt-dlp stdout:\n' + redact(error.stdoutData).trim());
      }

      if (attempt.classification === 'storage') break;
      retryAfterMs = parseRetryAfter(error.stderrData);
      if ((accountFirst || background) && !(useCookies && sessionRejected)) {
        providerLimit = isProviderLimit(error, attempt.classification);
        // Another client or account state must not be used to get around a restriction. An
        // anonymous refusal still leaves the account's own access to the video.
        const accountCanHelp = !useCookies && session.usable && !sessionRejected;
        if (providerLimit || (attempt.classification === 'restricted' && !accountCanHelp)) break;
      }

      if (!titleKnown) break;

      const nextAttempt = plan
        .slice(index + 1)
        .find((next) => !(next.useCookies && sessionRejected));
      if (nextAttempt && onRetry) {
        try {
          await onRetry({
            failedAttempt: attempt,
            nextStrategy: nextAttempt.strategy.name,
            nextUseCookies: nextAttempt.useCookies,
            attemptNumber: attemptHistory.length + 1
          });
        } catch (callbackError) {
          console.warn('[Download Recovery] Could not send retry status:', callbackError.message);
        }
      }
    }
  }

  const file = trace.measure(
    'filesystem',
    () => (titleKnown ? findDownloadedFile({ id, titleSan }) : null),
    (found) => ({ found: Boolean(found) }),
    { op: 'confirm-output', process: 'download' }
  );

  if (!file) {
    const diagnostic = attempts
      .map(
        (attempt, index) =>
          `${index + 1}. ${attempt.strategy} (${attempt.useCookies ? 'with cookies' : 'without cookies'}): ${attempt.classification} (${attempt.message})`
      )
      .join('\n');
    throw {
      code: lastError?.code ?? 0,
      classification: lastError ? classifyDownloadError(lastError) : 'missing-output',
      stderrData: diagnostic || 'Downloaded file not found after yt-dlp reported success.',
      stdoutData: redact(lastError?.stdoutData),
      providerLimit,
      retryAfterMs,
      withoutMetadata: !titleKnown,
      attempts,
      attemptHistory
    };
  }

  const filepath = path.join(musicDir, file);

  return {
    filePath: filepath,
    usedFallback: attempts.length > 0,
    attempts,
    attemptHistory,
    strategy: successfulAttempt.strategy,
    strategyKey: successfulAttempt.strategyKey,
    usedCookies: successfulAttempt.useCookies
  };
}

module.exports = {
  DOWNLOAD_STRATEGIES,
  DOWNLOAD_STRATEGY_ORDER,
  buildDownloadAttemptPlan,
  buildExtractorArg,
  buildExtractorArgs,
  classifyDownloadError,
  diagnoseDownloadError,
  recoveryStrategiesFor,
  summarizeAttempt,
  runYtDlpDownload,
  parseRetryAfter,
  foregroundDownloadCount,
  onForegroundDownloadEnd,
  downloadTrack
};
