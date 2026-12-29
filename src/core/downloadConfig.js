// Environment configuration for the music download feature. Every value is read once at startup
// so a running bot never changes behaviour mid-request. Nothing here is secret; the public base
// URL is shown to users as part of their download link.
const path = require('path');
const { resolveIndexPath } = require('./libraryPaths');

function numberFromEnv(name, fallback, { min, max } = {}) {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  const clamped = Math.min(max ?? Infinity, Math.max(min ?? 0, value));
  return clamped;
}

// Temporary archives live beside the persistent library, never inside it.
function downloadDirectory() {
  return path.resolve(
    process.env.DOWNLOAD_DIR || path.join(path.dirname(resolveIndexPath()), 'downloads')
  );
}

const config = {
  // The whole feature, command and HTTP service together.
  enabled: process.env.DOWNLOAD_ENABLED !== 'false',
  // Shown to users; HTTPS is terminated by the reverse proxy in production.
  publicBaseUrl: (process.env.DOWNLOAD_PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
  // Internal HTTP server. In production only the reverse proxy can reach it.
  httpPort: numberFromEnv('DOWNLOAD_HTTP_PORT', 8097, { min: 1, max: 65535 }),
  // Token lifetime in seconds, counted from the moment the archive becomes ready.
  tokenTtlSeconds: numberFromEnv('DOWNLOAD_TOKEN_TTL_SECONDS', 600, { min: 30 }),
  // Accepted HTTP downloads per token, shared across all clients.
  maxRequestsPerToken: numberFromEnv('DOWNLOAD_MAX_REQUESTS_PER_TOKEN', 5, { min: 1 }),
  downloadDirectory,
  cleanupIntervalMs: numberFromEnv('DOWNLOAD_CLEANUP_INTERVAL_MS', 60_000, { min: 5_000 }),
  // How many ZIP archives may be generated at the same time.
  archiveConcurrency: numberFromEnv('DOWNLOAD_ARCHIVE_CONCURRENCY', 2, { min: 1 }),
  // Refuse new archives once the temporary directory holds more than this.
  maxStorageBytes: numberFromEnv('DOWNLOAD_MAX_STORAGE_BYTES', 2 * 1024 * 1024 * 1024),
  // Interactive "download" prompt waits this long for the user's reply.
  sessionTimeoutSeconds: numberFromEnv('DOWNLOAD_SESSION_TIMEOUT_SECONDS', 60, { min: 10 }),
  // A request still preparing after this long is a leftover of a crash; its archive is partial.
  stalePreparingMs: 30 * 60_000
};

module.exports = { config, downloadDirectory };
