// Environment configuration for the music download feature. Every value is read once at startup
// so a running bot never changes behaviour mid-request. Nothing here is secret; the public base
// URL is shown to users as part of their download link.
const path = require('path');
const { availableCpus } = require('./cpuAllocation');
const { resolveIndexPath } = require('./libraryPaths');

function numberFromEnv(name, fallback, { min = 0, max = Infinity } = {}) {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(Math.min(max, Math.max(min, value)));
}

// Temporary archives live beside the persistent library, never inside it.
function downloadDirectory() {
  return path.resolve(
    process.env.DOWNLOAD_DIR || path.join(path.dirname(resolveIndexPath()), 'downloads')
  );
}

// The address links are built from, without a trailing slash, or null when it is missing or could
// not produce a working link.
function parsePublicBaseUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
    if (url.search || url.hash) return null;
    return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

const MIB = 1024 * 1024;

const config = {
  // The whole feature, command and HTTP service together.
  enabled: process.env.DOWNLOAD_ENABLED !== 'false',
  // Shown to users; HTTPS is terminated in front of the bot (Cloudflare Tunnel or a proxy).
  publicBaseUrl: parsePublicBaseUrl(process.env.DOWNLOAD_PUBLIC_BASE_URL),
  // Internal HTTP server. Compose publishes it on the host's loopback interface only.
  httpPort: numberFromEnv('DOWNLOAD_HTTP_PORT', 8097, { min: 1, max: 65535 }),
  downloadDirectory,

  // --- Links ---
  // Token lifetime in seconds, counted from the moment the archive becomes ready.
  tokenTtlSeconds: numberFromEnv('DOWNLOAD_TOKEN_TTL_SECONDS', 600, { min: 30 }),
  // Accepted HTTP downloads per token, shared across all clients.
  maxRequestsPerToken: numberFromEnv('DOWNLOAD_MAX_REQUESTS_PER_TOKEN', 5, { min: 1 }),
  // A transfer without progress for this long, or running this long in total, is ended.
  transferIdleMs: numberFromEnv('DOWNLOAD_TRANSFER_IDLE_SECONDS', 60, { min: 5 }) * 1000,
  transferMaxMs: numberFromEnv('DOWNLOAD_TRANSFER_MAX_SECONDS', 3600, { min: 60 }) * 1000,
  // How long a shutdown waits for running transfers. Docker kills the bot after ten seconds.
  shutdownGraceMs: 3000,

  // --- Archives ---
  cleanupIntervalMs: numberFromEnv('DOWNLOAD_CLEANUP_INTERVAL_MS', 60_000, { min: 5_000 }),
  // Conversions to MP3 at the same time, in the whole bot. Each one keeps about one core busy.
  conversionConcurrency: numberFromEnv('DOWNLOAD_CONVERSION_CONCURRENCY', availableCpus().capacity, {
    min: 1,
    max: 64
  }),
  // How many ZIP archives may be generated at the same time.
  archiveConcurrency: numberFromEnv('DOWNLOAD_ARCHIVE_CONCURRENCY', 2, { min: 1 }),
  // The ZIP format used here cannot describe 4 GiB or more.
  maxArchiveBytes: numberFromEnv('DOWNLOAD_MAX_ARCHIVE_BYTES', 1024 * MIB, {
    min: 1,
    max: 4095 * MIB
  }),
  // All temporary archives together, including the ones still being written.
  maxStorageBytes: numberFromEnv('DOWNLOAD_MAX_STORAGE_BYTES', 2048 * MIB),
  // A link that ended is remembered this long, so that it answers "expired" and not "unknown".
  endedLinkRetentionMs: 24 * 60 * 60_000,

  // --- Requests ---
  // Interactive "download" prompt waits this long for the user's reply.
  sessionTimeoutSeconds: numberFromEnv('DOWNLOAD_SESSION_TIMEOUT_SECONDS', 60, { min: 10 }),
  maxActivePerUser: numberFromEnv('DOWNLOAD_MAX_ACTIVE_PER_USER', 2, { min: 1 }),
  maxPlaylistTracks: numberFromEnv('DOWNLOAD_MAX_PLAYLIST_TRACKS', 100, { min: 1, max: 5000 }),
  // Least time between two edits of a progress message.
  progressIntervalMs: numberFromEnv('DOWNLOAD_PROGRESS_INTERVAL_MS', 2500, { min: 1000 }),

  // --- Acquisition, shared by every download request ---
  acquisitionConcurrency: numberFromEnv('DOWNLOAD_ACQUISITION_CONCURRENCY', 2, {
    min: 1,
    max: 8
  }),
  acquisitionIntervalMs: numberFromEnv('DOWNLOAD_ACQUISITION_INTERVAL_MS', 500, { min: 1 }),
  acquisitionMaxRetries:
    process.env.DOWNLOAD_ACQUISITION_MAX_RETRIES === '0'
      ? 0
      : numberFromEnv('DOWNLOAD_ACQUISITION_MAX_RETRIES', 3, { min: 1, max: 10 }),
  // When the provider asks for a longer pause than this, waiting requests end instead.
  acquisitionMaxPauseMs:
    numberFromEnv('DOWNLOAD_ACQUISITION_MAX_PAUSE_SECONDS', 300, { min: 1 }) * 1000
};

module.exports = { config, downloadDirectory, parsePublicBaseUrl };
