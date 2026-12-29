// Secure HTTP delivery of generated ZIP archives, plus the archive lifecycle cleanup.
//
// The server is a plain node:http listener on an internal port. In production the reverse proxy
// terminates HTTPS and forwards /download/<token> here; no public port is exposed directly.
// Tokens are validated by SHA-256 hash lookup, the per-token request limit is enforced by a
// single atomic SQLite UPDATE, and archives are streamed from disk — never buffered in memory.
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { config, downloadDirectory } = require('../core/downloadConfig');
const { DownloadRepository } = require('../database/downloadRepository');
const { recordDownloadHttpRequest, recordDownloadCleanup } = require('./analyticsService');

// base64url of 32 random bytes; anything else is rejected before touching the database.
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
// Crawlers that only fetch a link to render a preview. Their requests never count against the
// per-token limit, and they never receive the archive body.
const PREVIEW_USER_AGENT =
  /Discordbot|Twitterbot|WhatsApp|TelegramBot|Slackbot|LinkedInBot|facebookexternalhit|Facebot|Googlebot|Bingbot|DuckDuckBot|applebot|Prettier|embedly|linkpreview/i;

const PARTS_DIRECTORY = '.parts';
// Files nobody references are only removed once they are old enough that an in-progress
// archive generation cannot own them.
const ORPHAN_MAX_AGE_MS = 2 * 60 * 60 * 1000;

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

function ensureDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true });
}

// A stored archive path must be a plain basename inside the download directory; anything else
// (traversal, absolute paths, symlinks) is never served and never deleted.
function resolveArchivePath(archivePath) {
  if (
    typeof archivePath !== 'string' ||
    !archivePath ||
    archivePath !== path.basename(archivePath)
  ) {
    return null;
  }
  const root = path.resolve(downloadDirectory());
  const resolved = path.resolve(root, archivePath);
  return resolved.startsWith(root + path.sep) ? resolved : null;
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

// Serves the archive for an accepted request. Range requests are answered with the full body
// (200): a resumed or repeated transfer always consumes one request, so neither Range nor an
// interrupted download can be used to get extra copies.
function streamArchive(req, res, request) {
  const archivePath = resolveArchivePath(request.archive_path);
  if (!archivePath) {
    console.error('[Download Link] Refusing to serve an archive outside the download directory');
    return sendError(res, 500, 'Internal server error.');
  }
  const disposition = `attachment; filename="download.zip"; filename*=UTF-8''${encodeURIComponent(
    request.archive_filename || 'download.zip'
  )}`;
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Length': request.archive_size,
    'Content-Disposition': disposition,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'none'
  });

  beginTransfer(request.id);
  const stream = fs.createReadStream(archivePath);
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    endTransfer(request.id);
    stream.destroy();
  };
  res.once('close', finish);
  stream.once('error', (error) => {
    // Diagnostics only; the client just sees a dropped connection.
    console.error('[Download Link] Archive transfer failed:', error.message);
    finish();
    if (!res.headersSent) sendError(res, 500, 'Internal server error.');
    else res.destroy();
  });
  stream.pipe(res);
  res.once('finish', finish);
}

async function handleDownloadRequest(req, res, repository) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendError(res, 404, 'Not found.');
  }
  let token;
  try {
    const url = new URL(req.url, 'http://localhost');
    const match = /^\/download\/([^/?#]+)$/.exec(url.pathname);
    token = match ? match[1] : null;
  } catch {
    return sendError(res, 404, 'Not found.');
  }
  if (!token || !TOKEN_PATTERN.test(token)) {
    return sendError(res, 404, 'Not found.');
  }

  let request;
  try {
    request = repository.findByTokenHash(
      require('crypto').createHash('sha256').update(token).digest('hex')
    );
  } catch (error) {
    console.error('[Download Link] Token lookup failed:', error.message);
    return sendError(res, 500, 'Internal server error.');
  }
  if (!request) return sendError(res, 404, 'Not found.');

  if (request.status !== 'ready') return sendError(res, 410, 'This download link has expired.');
  if (new Date(request.expires_at) <= new Date()) {
    return sendError(res, 410, 'This download link has expired.');
  }

  if (isPreviewRequest(req)) {
    // A link preview only proves the link resolves; it never receives the archive and never
    // counts against the request limit.
    recordDownloadHttpRequest({ status: 'preview' });
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      // An empty body must declare an empty length, or clients wait for bytes that never arrive.
      'Content-Length': 0,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    return res.end();
  }

  if (req.method === 'HEAD') {
    // Headers only, still no request consumed.
    if (request.accepted_requests >= request.max_requests) {
      recordDownloadHttpRequest({ status: 'rate-limited' });
      return sendError(res, 429, 'Too many requests.');
    }
    recordDownloadHttpRequest({ status: 'head' });
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': request.archive_size,
      'Content-Disposition': `attachment; filename="download.zip"; filename*=UTF-8''${encodeURIComponent(
        request.archive_filename || 'download.zip'
      )}`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': 'none'
    });
    return res.end();
  }

  // GET: the atomic counter move is the single gate for every client, shared across all of them.
  const result = repository.consumeRequest(token);
  if (result.outcome === 'not-found') return sendError(res, 404, 'Not found.');
  if (result.outcome === 'expired') {
    recordDownloadHttpRequest({ status: 'expired' });
    return sendError(res, 410, 'This download link has expired.');
  }
  if (result.outcome === 'exhausted') {
    recordDownloadHttpRequest({ status: 'rate-limited' });
    return sendError(res, 429, 'Too many requests.');
  }
  recordDownloadHttpRequest({ status: 'accepted' });
  streamArchive(req, res, result.request);
}

let server = null;
let cleanupTimer = null;

async function startDownloadHttpServer({ repository = new DownloadRepository() } = {}) {
  if (server) return server;
  ensureDirectory(downloadDirectory());
  ensureDirectory(path.join(downloadDirectory(), PARTS_DIRECTORY));
  server = http.createServer((req, res) => {
    handleDownloadRequest(req, res, repository).catch((error) => {
      // Never expose exception details or internals to the client.
      console.error('[Download Link] Unexpected error:', error.message);
      if (!res.headersSent) sendError(res, 500, 'Internal server error.');
      else res.destroy();
    });
  });
  // Keep the response headers out of slow-client attacks without affecting normal transfers.
  server.requestTimeout = 0;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.httpPort, '0.0.0.0', resolve);
  });
  // Port 0 means "any free port"; report the one the OS actually assigned.
  console.log(`[Download Link] Listening on internal port ${server.address().port}`);
  return server;
}

async function stopDownloadHttpServer() {
  const closing = server;
  server = null;
  if (!closing) return;
  await new Promise((resolve) => closing.close(resolve));
  // Interrupted transfers keep their consumed request; the counter already moved.
  closing.closeAllConnections?.();
}

// Removes archives that are expired, exhausted, failed, or orphans of a crashed run. A row is
// only removed once no HTTP transfer is active, so cleanup never interrupts a download.
async function runCleanup({ repository = new DownloadRepository(), now = new Date() } = {}) {
  const root = downloadDirectory();
  ensureDirectory(root);
  let deletedArchives = 0;
  let deletedBytes = 0;
  let orphansRemoved = 0;

  const candidates = repository.cleanupCandidates({
    now,
    staleBefore: new Date(now.getTime() - config.stalePreparingMs)
  });
  for (const row of candidates) {
    const stalePreparing = row.status === 'preparing';
    if (!stalePreparing) {
      const expired = row.status === 'ready' && row.expires_at && new Date(row.expires_at) <= now;
      const exhausted = row.status === 'ready' && row.accepted_requests >= row.max_requests;
      const failed = row.status === 'failed';
      if (!expired && !exhausted && !failed) continue;
      if (hasActiveTransfer(row.id)) continue;
    }
    try {
      if (row.archive_path) {
        const archivePath = resolveArchivePath(row.archive_path);
        if (archivePath) {
          const stats = await fsp.lstat(archivePath).catch(() => null);
          if (stats?.isFile()) {
            await fsp.unlink(archivePath);
            deletedArchives++;
            deletedBytes += stats.size;
          }
        } else {
          console.error('[Download Cleanup] Skipped an archive with an invalid stored path');
        }
      }
      repository.remove(row.id);
    } catch (error) {
      console.error('[Download Cleanup] Could not clean a request:', error.message);
    }
  }

  // Orphan files: anything in the download directory (or its parts folder) that no row claims
  // and that is old enough to be a leftover of a crashed generation.
  const claimed = new Set(
    repository.allArchivePaths().map((archivePath) => path.basename(archivePath))
  );
  for (const directory of [root, path.join(root, PARTS_DIRECTORY)]) {
    let names;
    try {
      names = await fsp.readdir(directory);
    } catch {
      continue;
    }
    for (const name of names) {
      if (claimed.has(name)) continue;
      const filePath = path.join(directory, name);
      try {
        const stats = await fsp.lstat(filePath);
        if (!stats.isFile()) continue;
        if (now.getTime() - stats.mtimeMs < ORPHAN_MAX_AGE_MS) continue;
        await fsp.unlink(filePath);
        orphansRemoved++;
        deletedArchives++;
        deletedBytes += stats.size;
      } catch (error) {
        console.error('[Download Cleanup] Could not remove an orphan file:', error.message);
      }
    }
  }

  if (deletedArchives || orphansRemoved) {
    recordDownloadCleanup({
      archives: deletedArchives,
      bytes: deletedBytes,
      orphans: orphansRemoved
    });
    console.log(
      `[Download Cleanup] Removed ${deletedArchives} archive(s), ${orphansRemoved} orphan(s), ${deletedBytes} bytes`
    );
  }
  return { deletedArchives, deletedBytes, orphansRemoved };
}

// Total bytes currently held by temporary archives; used to refuse new work when the temporary
// storage limit is reached.
async function getStorageUsage() {
  const root = downloadDirectory();
  let total = 0;
  for (const directory of [root, path.join(root, PARTS_DIRECTORY)]) {
    let names;
    try {
      names = await fsp.readdir(directory);
    } catch {
      continue;
    }
    for (const name of names) {
      const stats = await fsp.lstat(path.join(directory, name)).catch(() => null);
      if (stats?.isFile()) total += stats.size;
    }
  }
  return total;
}

function startDownloadMaintenance({ intervalMs = config.cleanupIntervalMs } = {}) {
  stopDownloadMaintenance();
  ensureDirectory(downloadDirectory());
  ensureDirectory(path.join(downloadDirectory(), PARTS_DIRECTORY));
  // Run once at startup so archives left by a previous run are cleaned immediately.
  runCleanup().catch((error) =>
    console.error('[Download Cleanup] Startup cleanup failed:', error.message)
  );
  cleanupTimer = setInterval(() => {
    runCleanup().catch((error) =>
      console.error('[Download Cleanup] Cleanup failed:', error.message)
    );
  }, intervalMs);
  cleanupTimer.unref?.();
}

function stopDownloadMaintenance() {
  if (cleanupTimer) clearInterval(cleanupTimer);
  cleanupTimer = null;
}

module.exports = {
  PARTS_DIRECTORY,
  TOKEN_PATTERN,
  beginTransfer,
  endTransfer,
  hasActiveTransfer,
  resolveArchivePath,
  startDownloadHttpServer,
  stopDownloadHttpServer,
  runCleanup,
  getStorageUsage,
  startDownloadMaintenance,
  stopDownloadMaintenance
};
