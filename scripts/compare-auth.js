#!/usr/bin/env node

/*
 * Compares anonymous and signed-in downloads through the bot's own yt-dlp call, and checks whether
 * the account in cookies.txt is recognized as signed in and as Premium. Works in a container that
 * does not contain this file yet:
 *
 *   docker compose exec -T discord-bot node - VIDEO_ID [VIDEO_ID...] < scripts/compare-auth.js
 *
 * Prints only fixed facts, counts and timings: never cookies, tokens, URLs or raw yt-dlp output.
 * Downloads go to a temporary directory, and the bot's library is not opened.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRequire } = require('module');
const { spawnSync } = require('child_process');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-auth-'));
process.env.MUSIC_INDEX_PATH = path.join(directory, 'index.json');
process.on('exit', () => fs.rmSync(directory, { recursive: true, force: true }));
// Modules are found from the current directory, because this script may be read from stdin.
const load = createRequire(path.join(process.cwd(), 'package.json'));
const { runYtDlpDownload, classifyDownloadError, DOWNLOAD_STRATEGIES } = load(
  './src/services/downloadService'
);
const { ytDlpPath } = load('./src/core/binaries');
load('./src/database/store').closeDatabase();

const RUNS = 2;
const PAUSE_MS = 4000;
const cookiesPath = path.join(process.cwd(), 'cookies.txt');
const seconds = (ms) => (Number.isFinite(ms) ? (ms / 1000).toFixed(1) : '-');

// Reads names and expiry dates only.
function inspectCookies() {
  let text;
  try {
    text = fs.readFileSync(cookiesPath, 'utf8');
  } catch {
    return { usable: false };
  }
  const cookies = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^#HttpOnly_/, '').split('\t'))
    .filter((fields) => fields.length >= 7 && /(^|\.)youtube\.com$/.test(fields[0]))
    .map(([, , , , expires, name]) => ({ name, expires: Number(expires) }));
  const now = Date.now() / 1000;
  const valid = cookies.filter(({ expires }) => !expires || expires > now);
  const names = new Set(valid.map(({ name }) => name));
  const signedIn =
    names.has('LOGIN_INFO') &&
    ['SAPISID', '__Secure-1PAPISID', '__Secure-3PAPISID'].some((name) => names.has(name));
  return {
    usable: signedIn,
    youtube_cookies: cookies.length,
    expired: cookies.length - valid.length,
    login_info: names.has('LOGIN_INFO'),
    account_ids: signedIn
  };
}

// The Liked videos list only opens for the signed-in account. Its contents are discarded.
function opensPrivateList() {
  const { status } = spawnSync(
    ytDlpPath,
    ['--cookies', cookiesPath, '--flat-playlist', '-I', '1', '--print', 'id', ':ytfav'],
    { stdio: 'ignore', timeout: 60000 }
  );
  return status === 0;
}

function describeOutput(output) {
  const all = (pattern) => [...new Set([...output.matchAll(pattern)].map((match) => match[1]))];
  return {
    account_cookies: /Found YouTube account cookies/.test(output),
    premium: /Detected YouTube Premium subscription/.test(output),
    rejected_cookies: /account cookies are no longer valid/.test(output),
    clients: all(/Downloading ([a-z_ ]+) player API JSON/g).join('+'),
    media_client: all(/Invoking \w+ downloader on [^\n]*?[?&]c=(\w+)/g).join('+'),
    format: all(/Downloading \d+ format\(s\): ([\w.+-]+)/g).join('+'),
    ads: all(/Detected (an? (?:\d+s )?ad(?: skippable after [\d.]+s)? for \w+)/g).join(', '),
    required_wait: Number(all(/Sleeping ([\d.]+) seconds as required by the site/g)[0] || 0),
    po_tokens: all(/Retrieved a (\w+ PO Token for \w+) client/g).join(', '),
    // yt-dlp binds media tokens to the account when it has one, or else to an anonymous visitor.
    missing_account_id: /Missing required Data Sync ID/.test(output)
  };
}

// The part of the performance trace that the download reports to.
function createRecorder() {
  const stages = {};
  const noop = () => {};
  return {
    stages,
    enabled: true,
    now: () => performance.now(),
    record: (stage, ms) => (stages[stage] ??= ms),
    measure: (_stage, operation) => operation(),
    start: () => noop,
    event: noop,
    skip: noop,
    unavailable: noop
  };
}

async function download(id, useCookies, run) {
  const trace = createRecorder();
  const name = `${id}-${useCookies}-${run}`;
  const startedAt = performance.now();
  let output;
  let result = 'ok';
  try {
    output = await runYtDlpDownload({
      url: `https://www.youtube.com/watch?v=${id}`,
      filenameTemplate: `${name}.%(ext)s`,
      format: DOWNLOAD_STRATEGIES.preferredAudio.format,
      outputDir: directory,
      useCookies,
      trace
    });
  } catch (error) {
    output = error;
    result = classifyDownloadError(error);
  }
  const total = performance.now() - startedAt;
  const facts = describeOutput(`${output.stdoutData}\n${output.stderrData}`);
  let bytes = 0;
  for (const file of fs.readdirSync(directory).filter((entry) => entry.startsWith(name))) {
    bytes += fs.statSync(path.join(directory, file)).size;
    fs.rmSync(path.join(directory, file));
  }
  const { process_startup, remote_prepare, format_resolution, transfer_wait, transfer } =
    trace.stages;
  return {
    id,
    mode: useCookies ? 'account' : 'anonymous',
    result,
    total: seconds(total),
    extraction: seconds((process_startup || 0) + (remote_prepare || 0) + (format_resolution || 0)),
    required_wait: facts.required_wait.toFixed(1),
    network_wait: seconds(transfer_wait - facts.required_wait * 1000),
    transfer: seconds(transfer),
    MiB: (bytes / 1048576).toFixed(2),
    facts
  };
}

// Audio formats offered, without their URLs.
function listAudioFormats(id, useCookies) {
  const { stdout } = spawnSync(
    ytDlpPath,
    [
      '--js-runtimes',
      'node',
      ...(useCookies ? ['--cookies', cookiesPath] : []),
      '--extractor-args',
      `youtubepot-bgutilhttp:base_url=${process.env.BGUTIL_BASE_URL || 'http://127.0.0.1:4416'}`,
      '--print',
      '%(formats.:.{format_id,vcodec,acodec,abr})j',
      `https://www.youtube.com/watch?v=${id}`
    ],
    { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'] }
  );
  try {
    return JSON.parse(stdout)
      .filter(({ vcodec, acodec }) => vcodec === 'none' && acodec && acodec !== 'none')
      .map(({ format_id, acodec, abr }) => `${format_id}:${acodec}@${Math.round(abr) || '?'}k`)
      .join(' ');
  } catch {
    return 'unavailable';
  }
}

async function main() {
  const ids = process.argv.slice(2).filter((id) => /^[\w-]{11}$/.test(id));
  if (!ids.length) throw new Error('Give at least one 11-character YouTube video ID.');
  const version = spawnSync(ytDlpPath, ['--version'], { encoding: 'utf8' }).stdout?.trim();
  console.log(`yt-dlp ${version}`);
  const cookies = inspectCookies();
  console.log('cookies.txt:', JSON.stringify(cookies));
  if (!cookies.usable) {
    console.log('It holds no unexpired signed-in YouTube session, so only anonymous runs follow.');
  } else {
    console.log('Opens the private Liked videos list:', opensPrivateList());
  }

  const modes = cookies.usable ? [false, true] : [false];
  const rows = [];
  for (let run = 0; run < RUNS; run++) {
    for (const id of ids) {
      // Alternating the order keeps warm caches from favoring one mode.
      for (const useCookies of run % 2 ? [...modes].reverse() : modes) {
        const row = await download(id, useCookies, run);
        rows.push(row);
        console.log(`${row.mode} ${id} ${row.result} ${JSON.stringify(row.facts)}`);
        await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
        if (row.result === 'rate-limited') throw new Error('YouTube is limiting requests; stopped.');
      }
    }
  }
  console.table(rows.map(({ facts: _facts, ...row }) => row));
  for (const useCookies of modes) {
    const label = useCookies ? 'account' : 'anonymous';
    console.log(`Audio formats, ${label}: ${listAudioFormats(ids[0], useCookies)}`);
  }
}

main().catch((error) => {
  // Only this script's own messages: other errors could quote yt-dlp output.
  console.error(error instanceof Error ? error.message : 'The comparison failed.');
  process.exitCode = 1;
});
