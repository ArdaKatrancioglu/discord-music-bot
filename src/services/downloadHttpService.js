// Secure HTTP delivery of generated ZIP archives, plus the archive lifecycle cleanup.
//
// The server is a plain node:http listener on an internal port. HTTPS ends in front of it, in
// production at a Cloudflare Tunnel that forwards /download/<token> to the host's loopback port.
// Tokens are validated by SHA-256 hash lookup, the per-token request limit is enforced by a
// single atomic SQLite UPDATE, and archives are streamed from disk, never buffered in memory.
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { config } = require('../core/downloadConfig');
const { contentDisposition } = require('../core/downloadNames');
const { DownloadRepository, tokenHash } = require('../database/downloadRepository');
const { recordDownloadHttpRequest, recordDownloadCleanup } = require('./analyticsService');
const {
  activeRequests,
  directoryProblem,
  listFiles,
  ownerOf,
  prepareDirectory,
  removeEmptyDirectories,
  resolveArchivePath
} = require('./downloadStorage');

// base64url of 32 random bytes; anything else is rejected before touching the database.
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
// Crawlers that only fetch a link to render a preview. Their requests never count against the
// per-token limit, and they never receive the archive body.
const PREVIEW_USER_AGENT =
  /Discordbot|Twitterbot|WhatsApp|TelegramBot|Slackbot|LinkedInBot|facebookexternalhit|Facebot|Googlebot|Bingbot|DuckDuckBot|applebot|embedly|linkpreview/i;

// Files and rows nobody references are only removed once they are old enough that no other
// process can still be working on them.
const ORPHAN_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const STALE_PREPARING_MS = 30 * 60_000;

// Request ids with an open HTTP response. Cleanup never removes an archive mid-transfer.
const activeTransfers = new Map();

function beginTransfer(requestId) {
  activeTransfers.set(requestId, (activeTransfers.get(requestId) || 0) + 1);
}

function endTransfer(requestId) {
  const count = activeTransfers.get(requestId);
  if (count === undefined) return;
  if (count <= 1) activeTransfers.delete(requestId);
  else activeTransfers.set(requestId, count - 1);
}

function hasActiveTransfer(requestId) {
  return activeTransfers.has(requestId);
}

function sendError(res, status, text) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(text);
}

function isPreviewRequest(req) {
  return PREVIEW_USER_AGENT.test(String(req.headers['user-agent'] || ''));
}

function archiveHeaders(request) {
  return {
    'Content-Type': 'application/zip',
    'Content-Length': request.archive_size,
    'Content-Disposition': contentDisposition(request.archive_filename || 'download.zip'),
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'none'
  };
}

// The archive of a request, opened for reading, or null. Links are not followed.
async function openArchive(request) {
  const archivePath = resolveArchivePath(request.archive_path);
  if (!archivePath) return null;
  let handle;
  try {
    if (!(await fsp.lstat(archivePath)).isFile()) return null;
    handle = await fsp.open(archivePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stats = await handle.stat();
    if (stats.isFile() && stats.size === request.archive_size) return handle;
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('[Download Link] Could not open:', error.code);
  }
  await handle?.close();
  return null;
}

// Serves the archive for an accepted request. Range requests are answered with the full body
// (200): a resumed or repeated transfer always consumes one request, so neither Range nor an
// interrupted download can be used to get extra copies.
function streamArchive(res, request, handle) {
  beginTransfer(request.id);
  const stream = handle.createReadStream();
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    clearTimeout(deadline);
    endTransfer(request.id);
    stream.destroy();
  };
  // A client that stops reading, or reads next to nothing, must not keep the archive forever.
  const giveUp = (reason) => {
    if (settled) return;
    console.warn(`[Download Link] Ended a transfer of request ${request.id} (${reason})`);
    res.destroy();
  };
  const deadline = setTimeout(giveUp, config.transferMaxMs, 'too long');
  deadline.unref();
  res.setTimeout(config.transferIdleMs, () => giveUp('stalled'));
  res.once('close', finish);
  res.once('finish', finish);
  stream.once('error', (error) => {
    // Diagnostics only; the client just sees a dropped connection.
    if (!settled) console.error('[Download Link] Archive transfer failed:', error.message);
    finish();
    res.destroy();
  });
  res.writeHead(200, archiveHeaders(request));
  stream.pipe(res);
}

function sendExpired(res) {
  recordDownloadHttpRequest({ status: 'expired' });
  sendError(res, 410, 'This download link has expired.');
}

function sendExhausted(res) {
  recordDownloadHttpRequest({ status: 'rate-limited' });
  sendError(res, 429, 'Too many requests.');
}

async function handleDownloadRequest(req, res, repository) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 404, 'Not found.');
  let token;
  try {
    const { pathname } = new URL(req.url, 'http://localhost');
    token = /^\/download\/([^/]+)$/.exec(pathname)?.[1];
  } catch {
    // Answered like any other unknown address.
  }
  if (!token || !TOKEN_PATTERN.test(token)) return sendError(res, 404, 'Not found.');

  const request = repository.findByTokenHash(tokenHash(token));
  if (!request || !['ready', 'expired'].includes(request.status))
    return sendError(res, 404, 'Not found.');
  if (new Date(request.expires_at) <= new Date()) return sendExpired(res);
  // Also when its archive was already removed for that reason.
  if (request.accepted_requests >= request.max_requests && !isPreviewRequest(req))
    return sendExhausted(res);
  if (request.status !== 'ready') return sendExpired(res);

  if (isPreviewRequest(req)) {
    // A link preview only proves the link resolves; it never receives the archive and never
    // counts against the request limit.
    recordDownloadHttpRequest({ status: 'preview' });
    // An empty body must declare an empty length, or clients wait for bytes that never arrive.
    res.writeHead(200, { ...archiveHeaders(request), 'Content-Length': 0 });
    return res.end();
  }
  if (req.method === 'HEAD') {
    recordDownloadHttpRequest({ status: 'head' });
    res.writeHead(200, archiveHeaders(request));
    return res.end();
  }

  // Opened first: a request is only counted when there is something to send, and an open file
  // stays readable even if cleanup removes its name now.
  const handle = await openArchive(request);
  if (!handle) {
    console.error(`[Download Link] The archive of request ${request.id} is not available`);
    return sendError(res, 500, 'Internal server error.');
  }
  // GET: the atomic counter move is the single gate for every client, shared across all of them.
  let accepted = false;
  try {
    const { outcome } = repository.consumeRequest(token);
    if (outcome === 'not-found') return sendError(res, 404, 'Not found.');
    if (outcome === 'expired') return sendExpired(res);
    if (outcome === 'exhausted') return sendExhausted(res);
    accepted = true;
  } finally {
    if (!accepted) await handle.close();
  }
  recordDownloadHttpRequest({ status: 'accepted' });
  // The client may have left while the file was opened; its 'close' event is over then.
  if (res.destroyed) return handle.close();
  streamArchive(res, request, handle);
}

let server = null;
let cleanupTimer = null;

async function startDownloadHttpServer({ repository = new DownloadRepository() } = {}) {
  if (server) return server;
  prepareDirectory();
  const starting = http.createServer((req, res) => {
    handleDownloadRequest(req, res, repository).catch((error) => {
      // Never expose exception details or internals to the client.
      console.error('[Download Link] Unexpected error:', error.message);
      if (!res.headersSent) sendError(res, 500, 'Internal server error.');
      else res.destroy();
    });
  });
  await new Promise((resolve, reject) => {
    starting.once('error', reject);
    starting.listen(config.httpPort, '0.0.0.0', resolve);
  });
  server = starting;
  // Port 0 means "any free port"; report the one the OS actually assigned.
  console.log(`[Download Link] Listening on internal port ${server.address().port}`);
  return server;
}

const isDownloadServerRunning = () => Boolean(server);

// Running transfers get a moment to finish; a client that does not read cannot hold up the exit.
async function stopDownloadHttpServer({ graceMs = config.shutdownGraceMs } = {}) {
  const closing = server;
  server = null;
  if (!closing) return;
  const force = setTimeout(() => closing.closeAllConnections(), graceMs);
  await new Promise((resolve) => closing.close(resolve));
  clearTimeout(force);
}

// Removes the files of links that ended and whatever a crashed run left behind. Only files
// named by this service, or recorded in its table, are ever deleted, and never during a transfer
// or while their request is being prepared. `startup` skips the age checks: nothing from before
// the start can still be in progress.
async function runCleanup({
  repository = new DownloadRepository(),
  now = new Date(),
  startup = false
} = {}) {
  const result = { deletedArchives: 0, deletedBytes: 0, orphansRemoved: 0 };
  const problem = directoryProblem();
  if (problem) {
    console.error(`[Download Cleanup] Refused to clean DOWNLOAD_DIR: ${problem}`);
    return { ...result, refused: problem };
  }
  const isBusy = (requestId) => activeRequests.has(requestId) || hasActiveTransfer(requestId);
  const remove = async (filePath) => {
    const stats = await fsp.lstat(filePath).catch(() => null);
    if (!stats?.isFile()) return false;
    await fsp.unlink(filePath);
    if (filePath.endsWith('.zip')) result.deletedArchives++;
    result.deletedBytes += stats.size;
    return true;
  };

  const candidates = repository.cleanupCandidates({
    now,
    staleBefore: startup ? now : new Date(now.getTime() - STALE_PREPARING_MS),
    endedBefore: new Date(now.getTime() - config.endedLinkRetentionMs)
  });
  const files = await listFiles();
  for (const row of candidates) {
    if (isBusy(row.id)) continue;
    try {
      const archivePath = row.archive_path && resolveArchivePath(row.archive_path);
      if (archivePath) await remove(archivePath);
      else if (row.archive_path)
        console.error('[Download Cleanup] Skipped an archive with an invalid stored path');
      // The converted tracks of the request.
      for (const { name, filePath } of files) if (ownerOf(name) === row.id) await remove(filePath);
      if (row.status === 'ready') repository.end(row.id);
      else repository.remove(row.id);
    } catch (error) {
      console.error('[Download Cleanup] Could not clean a request:', error.message);
    }
  }

  // Leftovers without a row that is ready: whatever an interrupted request had written.
  const claimed = new Set(
    repository.allArchivePaths().map((stored) => ownerOf(path.posix.basename(stored)))
  );
  for (const { name, filePath, mtimeMs } of files) {
    const requestId = ownerOf(name);
    if (requestId === null || isBusy(requestId)) continue;
    if (claimed.has(requestId)) continue;
    if (!startup && now.getTime() - mtimeMs < ORPHAN_MAX_AGE_MS) continue;
    try {
      if (await remove(filePath)) result.orphansRemoved++;
    } catch (error) {
      console.error('[Download Cleanup] Could not remove an orphan file:', error.message);
    }
  }

  await removeEmptyDirectories();

  if (result.deletedBytes) {
    recordDownloadCleanup({
      archives: result.deletedArchives,
      bytes: result.deletedBytes,
      orphans: result.orphansRemoved
    });
    console.log(
      `[Download Cleanup] Removed ${result.deletedArchives} archive(s), ${result.orphansRemoved} orphan(s), ${result.deletedBytes} bytes`
    );
  }
  return result;
}

// Resolves once the leftovers of the previous run are gone. Call it before accepting commands.
async function startDownloadMaintenance({ intervalMs = config.cleanupIntervalMs } = {}) {
  stopDownloadMaintenance();
  let running = false;
  const clean = async (options) => {
    if (running) return;
    running = true;
    try {
      await runCleanup(options);
    } catch (error) {
      console.error('[Download Cleanup] Cleanup failed:', error.message);
    } finally {
      running = false;
    }
  };
  cleanupTimer = setInterval(clean, intervalMs);
  cleanupTimer.unref();
  await clean({ startup: true });
}

function stopDownloadMaintenance() {
  clearInterval(cleanupTimer);
  cleanupTimer = null;
}

module.exports = {
  TOKEN_PATTERN,
  beginTransfer,
  endTransfer,
  hasActiveTransfer,
  resolveArchivePath,
  startDownloadHttpServer,
  isDownloadServerRunning,
  stopDownloadHttpServer,
  runCleanup,
  startDownloadMaintenance,
  stopDownloadMaintenance
};
