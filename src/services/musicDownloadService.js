// The music download workflow: collect the requested tracks, pack them into one ZIP archive,
// register it for secure HTTP delivery, and report progress in Discord.
//
// This service never touches playback: no voice connection, no queue, no player. Tracks come from
// trackAcquisitionService, whatever kind of request they belong to.
const fsp = require('fs').promises;
const path = require('path');
const { performance } = require('perf_hooks');
const { randomBytes } = require('crypto');
const { config } = require('../core/downloadConfig');
const { archiveFileName, trackEntryName } = require('../core/downloadNames');
const { getTrackKey } = require('../core/musicIndex');
const { extractYouTubePlaylistUrl, extractYouTubeVideoId } = require('../core/youtubeMetadata');
const { DownloadRepository } = require('../database/downloadRepository');
const {
  recordDownloadBatch,
  recordDownloadFeatureCommand,
  recordDownloadFeaturePreparation
} = require('./analyticsService');
const { AcquisitionCancelled } = require('./acquisitionScheduler');
const { isDownloadServerRunning } = require('./downloadHttpService');
const {
  CANCEL_PREFIX,
  ProgressMessage,
  failureMessage,
  formatBytes,
  noticeMessage,
  progressMessage,
  statusMessage,
  successMessage
} = require('./downloadMessages');
const {
  activeRequests,
  archiveFilePath,
  closeRequestDirectory,
  createRequestDirectory,
  directoryProblem,
  partFilePath,
  releaseStorage,
  reserveStorage,
  storedArchivePath,
  trackFilePath
} = require('./downloadStorage');
const { audioDuration, convertToMp3, mp3Size } = require('./mp3Service');
const { createTrace } = require('./perfService');
const {
  DownloadError,
  acquireTrack,
  audioFileSize,
  failure,
  findLocalById,
  findLocalByName,
  listPlaylist,
  searchMusic,
  searchYouTube
} = require('./trackAcquisitionService');
const { createArchive, estimateArchiveSize } = require('./zipArchiveService');

const RESERVE_AHEAD_BYTES = 128 * 1024 * 1024;
// Titles yt-dlp lists for entries nobody can open.
const UNAVAILABLE_ENTRY = /^\[(?:private|deleted|unavailable) video\]$/i;

// Links are often pasted without https://, exactly as the play pipeline accepts them.
function queryIsUrl(query) {
  return /^(https?:\/\/|www\.|((music|m)\.)?youtube\.com\/|youtu\.be\/)/i.test(query);
}

// Requests being prepared, by job ID.
const jobs = new Map();

class DownloadJob {
  constructor({ message, query, receivedAt }) {
    // Independent of PERF_LOGGING; the trace takes the same name when there is one.
    this.id = `dl-${randomBytes(6).toString('hex')}`;
    this.message = message;
    this.query = query;
    this.userId = message.author.id;
    this.controller = new AbortController();
    this.startedAt = performance.now();
    this.trace = this.createTrace(this.id, receivedAt);
    this.metrics = {
      requested: 1,
      duplicates: 0,
      local: 0,
      acquired: 0,
      failed: 0,
      playlistMs: 0,
      queueWaitMs: 0,
      acquisitionMs: 0,
      retries: 0,
      rateLimits: 0,
      archiveMs: 0,
      archiveBytes: 0
    };
    this.requestId = null;
    this.entries = new Map(); // Audio file -> promise, see prepareTrack().
    this.planned = []; // Archive entries whose space is reserved.
    this.parts = 0;
    this.reserved = 0;
    this.runs = 0;
    this.firstStart = null;
    this.lastEnd = null;
  }

  createTrace(id, receivedAt) {
    const trace = createTrace({ receivedAt });
    if (trace.enabled) trace.id = id;
    return trace;
  }

  get signal() {
    return this.controller.signal;
  }

  cancel() {
    this.controller.abort();
  }

  throwIfCancelled() {
    if (this.signal.aborted) throw new AcquisitionCancelled();
  }

  // Scheduler options that also collect this request's numbers. Listing or searching is no
  // acquisition, so only its retries and rate limits count.
  schedule(trackId = null) {
    const trace = trackId ? this.createTrace(`${this.id}-${++this.runs}`) : this.trace;
    if (trackId && trace.enabled) trace.setTrack({ id: trackId });
    let started = false;
    return {
      trace,
      group: this.id,
      signal: this.signal,
      onStart: () => {
        started = true;
        if (trackId) this.firstStart ??= performance.now();
      },
      onSettled: ({ queueWaitMs, durationMs, retries, rateLimits, shared }) => {
        this.metrics.retries += retries;
        this.metrics.rateLimits += rateLimits;
        if (!trackId) return;
        if (started) this.lastEnd = performance.now();
        this.metrics.queueWaitMs += queueWaitMs;
        this.metrics.acquisitionMs += durationMs;
        trace.record('download_queue_wait', queueWaitMs);
        trace.record('download_acquisition', durationMs, { retries, rate_limits: rateLimits, shared });
      }
    };
  }

  summary() {
    const totalMs = performance.now() - this.startedAt;
    const span = this.lastEnd - this.firstStart;
    const processed = this.metrics.local + this.metrics.acquired;
    return {
      ...this.metrics,
      totalMs,
      effectiveConcurrency: span > 0 ? this.metrics.acquisitionMs / span : 0,
      tracksPerMinute: totalMs > 0 ? (processed / totalMs) * 60_000 : 0
    };
  }
}

// At most `limit` tasks run at once, the rest wait.
function createSemaphore(limit) {
  let active = 0;
  const waiting = [];
  return async function run(task) {
    // A finished task hands its place over, so nobody can slip in between.
    if (active >= limit) await new Promise((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

const archiveQueue = createSemaphore(config.archiveConcurrency);
const conversionQueue = createSemaphore(config.conversionConcurrency);

// --- Collecting tracks ---------------------------------------------------------------------
// Both kinds of request end as { tracks, source, failed, playlistTitle? }; tracks keep their order,
// are converted to MP3, and failed counts the ones left out.

async function collectSingle(job) {
  const { query, trace } = job;
  const found = await (queryIsUrl(query) ? findByUrl() : findByName());
  job.progress.show(statusMessage('Converting to MP3...'));
  await (await prepareTrack(job, found.track)).ready;
  job.metrics[found.source]++;
  return { tracks: [found.track], source: found.source, failed: 0 };

  function acquire(id, known) {
    job.progress.show(statusMessage('Acquiring audio...'));
    return acquireTrack(id, { known, ...job.schedule(id) });
  }

  async function findByUrl() {
    const id = extractYouTubeVideoId(query);
    if (!id)
      throw new DownloadError(
        'unsupported-source',
        'That source is not supported. Try a YouTube link or a song name.'
      );
    const local = await findLocalById(id);
    return local ? { track: local, source: 'local' } : acquire(id);
  }

  async function findByName() {
    const local = await findLocalByName(query, trace);
    if (local) return { track: local, source: 'local' };
    job.progress.show(statusMessage('Resolving track...'));
    const song = await searchMusic(query, trace);
    job.throwIfCancelled();
    if (song) {
      try {
        // Looks into the library again: the song may be there under another title.
        return await acquire(song.id, song);
      } catch (error) {
        // Like playback, tries the regular upload when the song itself cannot be downloaded.
        const final = ['provider-limited', 'storage-full'].includes(error.reason);
        if (error.cancelled || final) throw error;
      }
    }
    const video = await searchYouTube(query, job.schedule());
    return acquire(video.id, video);
  }
}

async function collectPlaylist(job, playlistUrl) {
  const { metrics } = job;
  job.progress.show(statusMessage('Loading the playlist...'));
  const limit = config.maxPlaylistTracks;
  const listingStarted = performance.now();
  const { title: playlistTitle, entries } = await listPlaylist(playlistUrl, {
    // One more than allowed tells a longer playlist from one that just fits.
    limit: limit + 1,
    ...job.schedule()
  }).catch((error) => {
    if (error.cancelled || error.reason === 'provider-limited') throw error;
    throw new DownloadError(
      'playlist-unavailable',
      'Couldn’t load this playlist. It may be private or no longer exist.'
    );
  });
  metrics.playlistMs = performance.now() - listingStarted;
  job.trace.record('playlist_resolution', metrics.playlistMs, { tracks: entries.length });
  if (!entries.length) throw new DownloadError('playlist-empty', 'This playlist is empty.');
  if (entries.length > limit)
    throw new DownloadError(
      'playlist-too-large',
      `This playlist is too long. Up to ${limit} tracks can be downloaded at once.`
    );

  const unique = [...new Map(entries.map((entry) => [entry.id, entry])).values()];
  metrics.requested = entries.length;
  metrics.duplicates = entries.length - unique.length;

  const found = new Array(unique.length).fill(null); // { track, source }
  const reasons = [];
  let fatal = null;
  const stop = new AbortController();
  const signal = AbortSignal.any([job.signal, stop.signal]);
  const report = (archiving = false) =>
    job.progress.show(
      progressMessage({
        jobId: job.id,
        playlistTitle,
        total: unique.length,
        local: metrics.local,
        acquired: metrics.acquired,
        failed: metrics.failed,
        archiving
      })
    );
  const abandon = (error) => {
    fatal ||= error;
    stop.abort();
  };
  // A track counts as done when its MP3 is.
  const accept = async (index, result, { ready }) => {
    await ready;
    found[index] = result;
    metrics[result.source]++;
  };
  const reject = (entry, error) => {
    if (error.cancelled) return;
    metrics.failed++;
    reasons.push(error.reason);
    console.warn(`[Download] ${job.id}: skipped track ${entry.id} (${error.reason})`);
    if (['storage-full', 'archive-too-large'].includes(error.reason)) abandon(error);
  };

  // Library tracks need no network and do not wait for the ones that do. They are planned one by
  // one, so that a playlist that is too large is noticed early, and converted side by side.
  const missing = [];
  const working = [];
  const work = (entry, task) =>
    working.push(task.catch((error) => reject(entry, error)).then(() => report()));
  report();
  for (const [index, entry] of unique.entries()) {
    job.throwIfCancelled();
    const track = await findLocalById(entry.id);
    if (track) {
      const prepared = prepareTrack(job, track, signal);
      work(
        entry,
        prepared.then((value) => accept(index, { track, source: 'local' }, value))
      );
      await prepared.catch(() => {});
    } else if (UNAVAILABLE_ENTRY.test(entry.title)) reject(entry, failure('source-unavailable'));
    else missing.push([index, entry]);
    // The failure of a plan is handled a moment after it.
    await null;
    if (fatal) throw fatal;
  }

  // Queued together, but started only as the shared scheduler allows.
  for (const [index, entry] of missing)
    work(
      entry,
      acquireTrack(entry.id, { ...job.schedule(entry.id), signal }).then(async (result) =>
        accept(index, result, await prepareTrack(job, result.track, signal))
      )
    );
  await Promise.all(working);
  job.throwIfCancelled();
  if (fatal) throw fatal;

  // Two video IDs can lead to the same recording in the library.
  const files = new Set();
  const included = found.filter((entry) => {
    if (!entry || files.has(entry.track.filePath)) return false;
    files.add(entry.track.filePath);
    return true;
  });
  metrics.duplicates += found.filter(Boolean).length - included.length;
  if (!included.length) {
    const limited = reasons.length && reasons.every((reason) => reason === 'provider-limited');
    if (limited) throw failure('provider-limited');
    throw new DownloadError(
      'no-tracks',
      'None of the tracks in this playlist could be prepared for download.'
    );
  }
  report(true);
  const sources = new Set(included.map(({ source }) => source));
  return {
    tracks: included.map(({ track }) => track),
    source: sources.size > 1 ? 'mixed' : [...sources][0],
    failed: metrics.failed,
    playlistTitle
  };
}

// --- Archive -------------------------------------------------------------------------------

function archiveTooLarge() {
  return new DownloadError(
    'archive-too-large',
    `This download is too large. Archives can be up to ${formatBytes(config.maxArchiveBytes)}.`
  );
}

// Space for everything the request writes: the archive, and the tracks converted for it. Both stay
// until the link ends.
function requiredStorage(entries) {
  return entries.reduce(
    (total, { converted, size }) => total + (converted ? size : 0),
    estimateArchiveSize(entries)
  );
}

// Every reservation looks at all files, so a playlist reserves space for several tracks at a time
// while there is plenty.
async function reserveFor(job) {
  const required = requiredStorage(job.planned);
  if (required <= job.reserved) return;
  for (const bytes of [required + RESERVE_AHEAD_BYTES, required])
    if (await reserveStorage(job.requestId, bytes)) {
      job.reserved = Math.max(job.reserved, bytes);
      return;
    }
  throw failure('storage-full');
}

// Checks a track and reserves its space. Returns { name, filePath, size, converted, source }, an
// archive entry whose size is an upper bound until convertEntry() has written its file.
async function planEntry(job, track) {
  const source = track.filePath;
  const size = await audioFileSize(source);
  if (!size) throw failure('audio-unavailable');
  let entry = { name: trackEntryName(track), filePath: source, size, converted: false, source };
  if (path.extname(source).toLowerCase() !== '.mp3') {
    const duration = await audioDuration(source);
    if (!duration) throw failure('audio-unavailable');
    const filePath = trackFilePath(job.requestId, ++job.parts);
    entry = { ...entry, filePath, size: mp3Size(duration), converted: true };
  }
  job.throwIfCancelled();
  job.planned.push(entry);
  if (estimateArchiveSize(job.planned) > config.maxArchiveBytes) throw archiveTooLarge();
  await reserveFor(job);
  return entry;
}

function convertEntry(job, entry, signal) {
  if (!entry.converted) return entry;
  return conversionQueue(async () => {
    try {
      const size = await convertToMp3(entry.source, entry.filePath, { signal });
      if (size > entry.size) throw new Error('The MP3 is larger than expected.');
      entry.size = size;
      return entry;
    } catch (error) {
      if (signal.aborted) throw new AcquisitionCancelled();
      console.error(`[Download] ${job.id}: ${path.basename(entry.source)}: ${error.message}`);
      throw failure('audio-unavailable');
    }
  });
}

// Plans a track and starts its conversion. Resolves once planned, to { ready }, a promise of the
// finished entry. Tracks that share a file share the work.
function prepareTrack(job, track, signal = job.signal) {
  const known = job.entries.get(track.filePath);
  if (known) return known;
  const prepared = planEntry(job, track).then((entry) => {
    const ready = Promise.resolve(convertEntry(job, entry, signal));
    ready.catch(() => {}); // Whoever needs the entry handles it.
    return { ready };
  });
  job.entries.set(track.filePath, prepared);
  return prepared;
}

// Waits for what is still running for a request, then returns its reservation: from now on its files
// count themselves. `discard` deletes them.
async function endWork(job, { discard = false } = {}) {
  for (const prepared of job.entries.values())
    await prepared.then(({ ready }) => ready).catch(() => {});
  await closeRequestDirectory(job.requestId, { discard });
  releaseStorage(job.requestId);
}

// One archive per request, written under another name and renamed only when complete,
// so a crash never leaves a half archive that looks finished. Its space is reserved already.
async function buildArchive(job, requestId, tracks) {
  const entries = [];
  for (const track of tracks) entries.push(await (await prepareTrack(job, track)).ready);

  const partPath = partFilePath(requestId);
  try {
    return await archiveQueue(async () => {
      job.throwIfCancelled();
      const startedAt = performance.now();
      const { archiveSize, entryCount } = await createArchive({
        outPath: partPath,
        entries,
        signal: job.signal
      });
      await fsp.rename(partPath, archiveFilePath(requestId));
      job.metrics.archiveMs = performance.now() - startedAt;
      job.metrics.archiveBytes = archiveSize;
      job.trace.record('archive_generation', job.metrics.archiveMs, {
        bytes: archiveSize,
        tracks: entryCount
      });
      return { archiveSize, entryCount };
    });
  } catch (error) {
    await fsp.unlink(partPath).catch(() => {});
    job.throwIfCancelled();
    console.error(`[Download] ${job.id}: archive generation failed:`, error.message);
    throw new DownloadError(
      'archive-failed',
      'Something went wrong while preparing the archive. Please try again later.'
    );
  }
}

// --- Request lifecycle ---------------------------------------------------------------------

// Why no request can succeed right now, or null. Checked before any work is done.
function unavailableReason() {
  if (!config.enabled)
    return new DownloadError('disabled', 'The download service is disabled on this server.');
  const problem = !config.publicBaseUrl
    ? 'DOWNLOAD_PUBLIC_BASE_URL is missing or not a valid address'
    : directoryProblem()
      ? `DOWNLOAD_DIR cannot be used: ${directoryProblem()}`
      : !isDownloadServerRunning() && 'the HTTP server is not running';
  if (!problem) return null;
  console.error(`[Download] Requests are refused: ${problem}`);
  return new DownloadError(
    'not-configured',
    'The download service is not configured on this server. Please contact the administrator.'
  );
}

async function runJob(job) {
  const { message, metrics } = job;
  const username = message.author.username;
  let repository;
  let requestId = null;
  let outcome;
  const playlistUrl = extractYouTubePlaylistUrl(job.query);
  try {
    repository = new DownloadRepository();
    const token = randomBytes(32).toString('base64url');
    requestId = repository.create({
      traceId: job.id,
      userId: job.userId,
      username,
      token,
      maxRequests: config.maxRequestsPerToken
    });
    activeRequests.add(requestId);
    job.requestId = requestId;
    createRequestDirectory(requestId, username);

    const collected = await (playlistUrl ? collectPlaylist(job, playlistUrl) : collectSingle(job));
    job.throwIfCancelled();
    const { tracks } = collected;
    if (!playlistUrl) job.progress.show(statusMessage('Preparing ZIP archive...'));
    const { archiveSize } = await buildArchive(job, requestId, tracks);
    job.throwIfCancelled();

    const archivePath = storedArchivePath(requestId);
    await endWork(job);
    const fileName = archiveFileName({ tracks, username });
    repository.linkTracks(requestId, tracks.map(getTrackKey));
    const readyAt = new Date();
    const ready = repository.markReady(requestId, {
      archivePath,
      archiveFilename: fileName,
      archiveSize,
      readyAt,
      expiresAt: new Date(readyAt.getTime() + config.tokenTtlSeconds * 1000)
    });
    if (!ready) throw new Error('The request ended before its archive was ready.');
    const payload = successMessage({
      ...collected,
      archiveSize,
      fileName,
      downloadUrl: `${config.publicBaseUrl}/download/${token}`
    });
    // The status message may have been deleted during a long playlist.
    await job.progress.finish(payload).catch(() => message.reply(payload));
    outcome = { success: true, source: collected.source };
  } catch (error) {
    const reason = error.cancelled ? 'cancelled' : error.reason || 'temporary-failure';
    outcome = { success: false, reason };
    if (!error.cancelled) {
      const detail = error instanceof DownloadError ? error.message : error.stack || error;
      console.error(`[Download] Request ${job.id} failed (${reason}):`, detail);
    }
    if (requestId !== null) {
      job.cancel(); // Conversions may still be running.
      await endWork(job, { discard: true });
      try {
        repository.markFailed(requestId);
      } catch (cleanupError) {
        console.warn('[Download] Cleanup will finish a failed request:', cleanupError.message);
      }
    }
    const text = error instanceof DownloadError ? error.message : failure('temporary-failure').message;
    await job.progress
      .finish(error.cancelled ? noticeMessage('Download cancelled.') : failureMessage(text))
      .catch((replyError) =>
        console.warn('[Download] Could not send the failure message:', replyError.message)
      );
  } finally {
    activeRequests.delete(requestId);
  }

  const summary = job.summary();
  recordDownloadFeaturePreparation({
    ...outcome,
    durationMs: summary.totalMs,
    archiveMs: metrics.archiveMs,
    archiveSize: metrics.archiveBytes
  });
  if (playlistUrl) recordDownloadBatch({ ...outcome, ...summary });
  job.trace.finish(outcome.success ? 'success' : outcome.reason === 'cancelled' ? 'cancelled' : 'failure', {
    source: outcome.source,
    reason: outcome.reason
  });
  const numbers = Object.entries(summary)
    .map(([key, value]) => `${key}=${Number.isInteger(value) ? value : value.toFixed(1)}`)
    .join(' ');
  const state = outcome.success ? `ready source=${outcome.source}` : `ended reason=${outcome.reason}`;
  console.log(`[Download] ${job.id} ${state} ${numbers}`);
}

const jobsOf = (userId) => [...jobs.values()].filter((job) => job.userId === userId);

async function refuse(message, error) {
  try {
    await message.reply(failureMessage(error.message));
  } catch {
    // The channel may have gone away between the command and the reply.
  }
  return null;
}

// Accepts a request and answers it. Resolves once the status message is sent, to the job or null;
// `job.done` resolves, and never rejects, when the request has ended.
async function startDownload({ message, query, receivedAt }) {
  const type = extractYouTubePlaylistUrl(query) ? 'playlist' : queryIsUrl(query) ? 'url' : 'search';
  recordDownloadFeatureCommand({ type });
  const unavailable = unavailableReason();
  if (unavailable) return refuse(message, unavailable);
  if (jobsOf(message.author.id).length >= config.maxActivePerUser)
    return refuse(
      message,
      new DownloadError(
        'too-many-requests',
        'You already have a download in progress. Wait for it, or type `download cancel`.'
      )
    );

  // Registered before anything is awaited, so that simultaneous commands are counted.
  const job = new DownloadJob({ message, query, receivedAt });
  jobs.set(job.id, job);
  try {
    const status = await message.reply(statusMessage('Checking music library...'));
    job.progress = new ProgressMessage(status);
  } catch (error) {
    jobs.delete(job.id);
    console.error('[Download] Could not send the status message:', error.message);
    return null;
  }
  job.done = runJob(job)
    .catch((error) => console.error(`[Download] ${job.id}: unexpected error:`, error))
    .finally(() => jobs.delete(job.id));
  return job;
}

// Returns how many requests of the user were cancelled.
function cancelDownloads(userId) {
  const running = jobsOf(userId);
  for (const job of running) job.cancel();
  return running.length;
}

function cancelAllDownloads() {
  for (const job of jobs.values()) job.cancel();
}

// The Cancel button of a progress message. Returns whether the interaction was one.
async function handleDownloadInteraction(interaction) {
  if (!interaction.isButton() || !interaction.customId.startsWith(CANCEL_PREFIX)) return false;
  const job = jobs.get(interaction.customId.slice(CANCEL_PREFIX.length));
  if (job && job.userId === interaction.user.id) {
    job.cancel();
    await interaction.deferUpdate();
  } else {
    const content = job
      ? 'Only the person who started this download can cancel it.'
      : 'This download has already ended.';
    await interaction.reply({ content, ephemeral: true });
  }
  return true;
}

module.exports = {
  cancelAllDownloads,
  cancelDownloads,
  handleDownloadInteraction,
  startDownload
};
