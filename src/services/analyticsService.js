const { openDatabase, transaction } = require('../database/database');
const { getDatabase } = require('../database/store');
const { AnalyticsRepository } = require('../database/analyticsRepository');

const analyticsEnabled =
  process.env.ANALYTICS_DISABLED !== 'true' && !process.env.NODE_TEST_CONTEXT;
// Disabled analytics still count for the current process, but are never persisted.
const repository = new AnalyticsRepository(
  analyticsEnabled ? getDatabase() : openDatabase(':memory:')
);
const startedAt = new Date().toISOString();

const TOTALS = [
  'playRequests',
  'searchRequests',
  'urlRequests',
  'playRequestSuccesses',
  'playRequestFailures',
  'playRequestDelegated',
  'playRequestCancelled',
  'cacheHits',
  'tracksStarted',
  'tracksCompleted',
  'tracksSkipped',
  'tracksStopped',
  'playbackErrors',
  'playbackShutdowns',
  'totalPlayedMs',
  'totalExpectedMs'
];

function emptyCounter() {
  return {
    attempts: 0,
    successes: 0,
    failures: 0,
    totalDurationMs: 0,
    totalBytes: 0,
    errors: {}
  };
}

function createEmptyAnalytics() {
  return {
    version: 1,
    createdAt: startedAt,
    updatedAt: startedAt,
    totals: Object.fromEntries(TOTALS.map((name) => [name, 0])),
    cacheHitsBySource: {},
    playOutcomesBySource: {},
    playFailuresByReason: {},
    playbackBySource: {},
    metadata: {
      pipelines: 0,
      successes: 0,
      failures: 0,
      cookieFallbacks: 0,
      totalDurationMs: 0,
      attempts: {
        withoutCookies: emptyCounter(),
        withCookies: emptyCounter()
      }
    },
    downloads: {
      pipelines: 0,
      successes: 0,
      failures: 0,
      fallbackSuccesses: 0,
      cookieFallbacks: 0,
      totalDurationMs: 0,
      attempts: {
        withoutCookies: {},
        withCookies: {}
      }
    },
    // Music download feature (ZIP links). Kept apart from the acquisition "downloads" scope and
    // from every playback counter, so neither pollutes the other.
    downloadFeature: {
      commands: 0,
      searchCommands: 0,
      urlCommands: 0,
      preparations: 0,
      successes: 0,
      failures: 0,
      localHits: 0,
      newAcquisitions: 0,
      totalPreparationMs: 0,
      totalArchiveMs: 0,
      totalArchiveBytes: 0,
      httpAccepted: 0,
      httpExpired: 0,
      httpRateLimited: 0,
      httpPreview: 0,
      httpHead: 0,
      cleanupArchives: 0,
      cleanupBytes: 0,
      cleanupOrphans: 0,
      playlistCommands: 0,
      batches: 0,
      batchSuccesses: 0,
      batchPartials: 0,
      batchCancelled: 0,
      batchTracks: 0,
      batchDuplicates: 0,
      batchLocal: 0,
      batchAcquired: 0,
      batchFailed: 0,
      batchTotalMs: 0,
      batchPlaylistMs: 0,
      batchQueueWaitMs: 0,
      batchAcquisitionMs: 0,
      batchRetries: 0,
      batchRateLimits: 0
    },
    recentEvents: []
  };
}

// Each event commits all of its changes together. Statistics must never break playback.
function record(write) {
  try {
    transaction(repository.db, () => {
      write();
      repository.touch();
    });
  } catch (error) {
    console.warn('[Analytics] Could not persist analytics:', error.message);
  }
}

const increment = (scope, name, amount) => repository.increment(scope, name, amount);
const addRecentEvent = (type, details) =>
  repository.addEvent({ at: new Date().toISOString(), type, ...details });
const wholeNumber = (value) => Math.max(0, Math.round(value || 0));
const cookieMode = (useCookies) => (useCookies ? 'withCookies' : 'withoutCookies');

function addAttempt(key, { name, success, durationMs, bytes, classification }) {
  repository.addAttempts(key, {
    name,
    attempts: 1,
    successes: success ? 1 : 0,
    failures: success ? 0 : 1,
    totalDurationMs: wholeNumber(durationMs),
    totalBytes: wholeNumber(bytes),
    errors: success ? {} : { [classification || 'unknown']: 1 }
  });
}

function recordPlayRequest({ type }) {
  record(() => {
    increment('totals', 'playRequests');
    increment('totals', type === 'url' ? 'urlRequests' : 'searchRequests');
  });
}

// provider is youtube-music or youtube; reason says why YouTube Music was not used.
function recordSearch({ provider, reason, durationMs, missing }) {
  record(() => {
    increment('totals', provider === 'youtube-music' ? 'musicSearches' : 'youtubeSearches');
    addRecentEvent('search', {
      provider,
      ...(reason ? { reason } : {}),
      ...(missing?.length ? { missing: missing.join(',') } : {}),
      durationMs: wholeNumber(durationMs)
    });
  });
}

function recordCacheHit({ source }) {
  record(() => {
    increment('totals', 'cacheHits');
    increment('cacheHitsBySource', source);
    addRecentEvent('cache-hit', { source: source || 'unknown' });
  });
}

function recordPlayOutcome({ outcome, source, reason, durationMs }) {
  record(() => {
    if (outcome === 'success') {
      increment('totals', 'playRequestSuccesses');
      increment('playOutcomesBySource', source);
    } else if (outcome === 'delegated') {
      increment('totals', 'playRequestDelegated');
    } else if (outcome === 'cancelled') {
      increment('totals', 'playRequestCancelled');
    } else {
      increment('totals', 'playRequestFailures');
      increment('playFailuresByReason', reason);
    }
    addRecentEvent('play-request-outcome', {
      outcome,
      ...(source ? { source } : {}),
      ...(reason ? { reason } : {}),
      durationMs: wholeNumber(durationMs)
    });
  });
}

function recordMetadataAttempt({ useCookies, success, durationMs, classification }) {
  record(() => {
    addAttempt(
      { pipeline: 'metadata', cookieMode: cookieMode(useCookies), strategy: '' },
      { success, durationMs, classification }
    );
    addRecentEvent('metadata-attempt', {
      cookieMode: useCookies ? 'with-cookies' : 'without-cookies',
      success,
      durationMs: Math.round(durationMs),
      ...(classification ? { classification } : {})
    });
  });
}

function recordMetadataPipeline({ success, durationMs, usedCookieFallback, classification }) {
  record(() => {
    increment('metadata', 'pipelines');
    increment('metadata', 'totalDurationMs', wholeNumber(durationMs));
    increment('metadata', success ? 'successes' : 'failures');
    if (usedCookieFallback) increment('metadata', 'cookieFallbacks');
    addRecentEvent('metadata-pipeline', {
      success,
      durationMs: Math.round(durationMs),
      usedCookieFallback: Boolean(usedCookieFallback),
      ...(classification ? { classification } : {})
    });
  });
}

function recordDownloadAttempt({
  useCookies,
  strategyKey,
  strategyName,
  success,
  durationMs,
  bytes,
  classification
}) {
  record(() => {
    addAttempt(
      { pipeline: 'downloads', cookieMode: cookieMode(useCookies), strategy: strategyKey },
      { name: strategyName, success, durationMs, bytes, classification }
    );
    addRecentEvent('download-attempt', {
      cookieMode: useCookies ? 'with-cookies' : 'without-cookies',
      strategy: strategyKey,
      success,
      durationMs: Math.round(durationMs),
      bytes: wholeNumber(bytes),
      ...(classification ? { classification } : {})
    });
  });
}

function recordDownloadPipeline({
  success,
  durationMs,
  attemptCount,
  usedCookieFallback,
  classification
}) {
  record(() => {
    increment('downloads', 'pipelines');
    increment('downloads', 'totalDurationMs', wholeNumber(durationMs));
    increment('downloads', success ? 'successes' : 'failures');
    if (success && attemptCount > 1) increment('downloads', 'fallbackSuccesses');
    if (usedCookieFallback) increment('downloads', 'cookieFallbacks');
    addRecentEvent('download-pipeline', {
      success,
      durationMs: Math.round(durationMs),
      attemptCount,
      usedCookieFallback: Boolean(usedCookieFallback),
      ...(classification ? { classification } : {})
    });
  });
}

function sourceForTrack(track) {
  return track?.source || (track?.filePath ? 'library' : 'unknown');
}

// --- Music download feature analytics -------------------------------------------------------
// Download events never touch playback counters. Raw tokens are never recorded anywhere.

function recordDownloadFeatureCommand({ type }) {
  record(() => {
    increment('downloadFeature', 'commands');
    const names = { url: 'urlCommands', playlist: 'playlistCommands' };
    increment('downloadFeature', names[type] || 'searchCommands');
    addRecentEvent('download-feature-command', { type });
  });
}

// One finished preparation, successful or not. source is 'local' or 'acquired'; reason explains
// a failure with a stable classification, never exception details. An archive of both kinds of
// tracks ('mixed') counts as neither; recordDownloadBatch() has the details.
function recordDownloadFeaturePreparation({
  success,
  source,
  durationMs,
  archiveMs,
  archiveSize,
  reason
}) {
  record(() => {
    increment('downloadFeature', 'preparations');
    increment('downloadFeature', success ? 'successes' : 'failures');
    if (success) {
      if (source === 'local') increment('downloadFeature', 'localHits');
      if (source === 'acquired') increment('downloadFeature', 'newAcquisitions');
      increment('downloadFeature', 'totalPreparationMs', wholeNumber(durationMs));
      if (archiveMs != null) increment('downloadFeature', 'totalArchiveMs', wholeNumber(archiveMs));
      if (archiveSize) increment('downloadFeature', 'totalArchiveBytes', wholeNumber(archiveSize));
    }
    addRecentEvent('download-feature-preparation', {
      success,
      ...(source ? { source } : {}),
      ...(reason ? { reason } : {}),
      durationMs: wholeNumber(durationMs),
      ...(archiveMs != null ? { archiveMs: wholeNumber(archiveMs) } : {}),
      ...(archiveSize ? { archiveBytes: wholeNumber(archiveSize) } : {})
    });
  });
}

// One playlist request, successful or not, with the numbers of DownloadJob.summary().
function recordDownloadBatch({ success, reason, source, ...numbers }) {
  record(() => {
    const count = (name, value) => value && increment('downloadFeature', name, wholeNumber(value));
    increment('downloadFeature', 'batches');
    if (success) increment('downloadFeature', 'batchSuccesses');
    if (success && numbers.failed) increment('downloadFeature', 'batchPartials');
    if (reason === 'cancelled') increment('downloadFeature', 'batchCancelled');
    count('batchTracks', numbers.requested);
    count('batchDuplicates', numbers.duplicates);
    count('batchLocal', numbers.local);
    count('batchAcquired', numbers.acquired);
    count('batchFailed', numbers.failed);
    count('batchTotalMs', numbers.totalMs);
    count('batchPlaylistMs', numbers.playlistMs);
    count('batchQueueWaitMs', numbers.queueWaitMs);
    count('batchAcquisitionMs', numbers.acquisitionMs);
    count('batchRetries', numbers.retries);
    count('batchRateLimits', numbers.rateLimits);
    addRecentEvent('download-batch', {
      success,
      ...(source ? { source } : {}),
      ...(reason ? { reason } : {}),
      ...Object.fromEntries(
        Object.entries(numbers).map(([name, value]) => [name, Math.round(value * 100) / 100])
      )
    });
  });
}

const DOWNLOAD_HTTP_STATUSES = {
  accepted: 'httpAccepted',
  expired: 'httpExpired',
  'rate-limited': 'httpRateLimited',
  preview: 'httpPreview',
  head: 'httpHead'
};

// Counters only: HTTP traffic can be frequent, and recentEvents is reserved for low-volume
// command lifecycle events.
function recordDownloadHttpRequest({ status }) {
  const name = DOWNLOAD_HTTP_STATUSES[status];
  if (!name) return;
  record(() => increment('downloadFeature', name));
}

function recordDownloadCleanup({ archives, bytes, orphans }) {
  record(() => {
    if (archives) increment('downloadFeature', 'cleanupArchives', wholeNumber(archives));
    if (bytes) increment('downloadFeature', 'cleanupBytes', wholeNumber(bytes));
    if (orphans) increment('downloadFeature', 'cleanupOrphans', wholeNumber(orphans));
  });
}

function recordPlaybackStart(session, track) {
  record(() => {
    increment('totals', 'tracksStarted');
    increment('playbackBySource', sourceForTrack(track));
    addRecentEvent('playback-start', {
      source: sourceForTrack(track),
      durationSeconds: Number(track?.duration) || null
    });
  });
  session.playbackAnalyticsRecordedGeneration = null;
}

const PLAYBACK_END_TOTALS = {
  completed: 'tracksCompleted',
  skipped: 'tracksSkipped',
  error: 'playbackErrors',
  shutdown: 'playbackShutdowns'
};

function recordPlaybackEnd(session, reason) {
  if (!session?.currentTrack || !session.trackStartedAt) return null;
  if (session.playbackAnalyticsRecordedGeneration === session.playbackGeneration) return null;

  const now = Date.now();
  const activePauseMs = session.pausedAt ? now - session.pausedAt : 0;
  const playedMs = Math.max(
    0,
    now - session.trackStartedAt - (session.pausedDurationMs || 0) - activePauseMs
  );
  const expectedMs = Math.max(0, (Number(session.currentTrack.duration) || 0) * 1000);

  session.playbackAnalyticsRecordedGeneration = session.playbackGeneration;
  record(() => {
    increment('totals', 'totalPlayedMs', Math.round(playedMs));
    increment('totals', 'totalExpectedMs', Math.round(expectedMs));
    increment('totals', PLAYBACK_END_TOTALS[reason] || 'tracksStopped');
    addRecentEvent('playback-end', {
      reason,
      source: sourceForTrack(session.currentTrack),
      playedMs: Math.round(playedMs),
      expectedMs: Math.round(expectedMs)
    });
  });
  return { playedMs, expectedMs };
}

function getAnalyticsSnapshot() {
  const stored = repository.read();
  const analytics = createEmptyAnalytics();
  analytics.createdAt = stored.createdAt || analytics.createdAt;
  analytics.updatedAt = stored.updatedAt || analytics.updatedAt;
  for (const { scope, name, value } of stored.counters) analytics[scope][name] = value;
  for (const row of stored.attempts) {
    const counter = {
      ...emptyCounter(),
      ...(row.name ? { name: row.name } : {}),
      attempts: row.attempts,
      successes: row.successes,
      failures: row.failures,
      totalDurationMs: row.total_duration_ms,
      totalBytes: row.total_bytes
    };
    const modes = analytics[row.pipeline].attempts;
    if (row.strategy) modes[row.cookie_mode][row.strategy] = counter;
    else modes[row.cookie_mode] = counter;
  }
  for (const row of stored.errors) {
    const mode = analytics[row.pipeline].attempts[row.cookie_mode];
    (row.strategy ? mode[row.strategy] : mode).errors[row.classification] = row.count;
  }
  analytics.recentEvents = stored.events;
  return analytics;
}

module.exports = {
  recordPlayRequest,
  recordPlayOutcome,
  recordCacheHit,
  recordSearch,
  recordMetadataAttempt,
  recordMetadataPipeline,
  recordDownloadAttempt,
  recordDownloadPipeline,
  recordPlaybackStart,
  recordPlaybackEnd,
  recordDownloadFeatureCommand,
  recordDownloadFeaturePreparation,
  recordDownloadBatch,
  recordDownloadHttpRequest,
  recordDownloadCleanup,
  getAnalyticsSnapshot
};
