const LRCLIB_SEARCH_URL = 'https://lrclib.net/api/search';
const { MessageFlags } = require('discord.js');
const REQUEST_TIMEOUT_MS = 8000;
const MAX_SLEEP_MS = 30000;
const MIN_REQUEST_GAP_MS = 250;
const LYRICS_SEARCH_VERSION = 3;
const {
  getArtistDirectory,
  getTrackFromCache,
  getTrackLyrics,
  updateTrackLyrics
} = require('../core/musicIndex');
const { analyzeTrackIdentity, parseTrackIdentity } = require('../core/trackIdentity');
const {
  assessCandidate,
  buildSearchQueries,
  isSynced,
  scoreCandidate,
  selectBestResult
} = require('../core/lyricsMatching');
const { createTtml, parseLrc } = require('../core/ttml');
const { NOOP_TRACE, describeError } = require('./perfService');

// Recent search results by video and identity, so that an answer is not requested twice.
const lyricsCache = new Map();
const FOUND_TTL_MS = 60000;
const MISSING_TTL_MS = 15000;
// Searches that are still running, shared by everyone who needs the same lyrics.
const activeSearches = new Map();
// Lyrics prepared during the download, by the queued track object of that one request.
const preparedLyrics = new WeakMap();
// Detailed lyrics diagnostics stay disabled during normal operation.
const debugLog = () => {};
let lrclibRequestQueue = Promise.resolve();
let lastRequestStartedAt = 0;
let rateLimitUntil = 0;

function waitFor(milliseconds, signal) {
  if (milliseconds <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('LRCLIB request aborted'));
      return;
    }

    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error('LRCLIB request aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function scheduleLrclibRequest(request, signal, endWait) {
  const previousRequest = lrclibRequestQueue.catch(() => {});
  let releaseQueue;
  lrclibRequestQueue = new Promise((resolve) => {
    releaseQueue = resolve;
  });

  await previousRequest;
  try {
    const normalGap = lastRequestStartedAt + MIN_REQUEST_GAP_MS - Date.now();
    const rateLimitGap = rateLimitUntil - Date.now();
    await waitFor(Math.max(0, normalGap, rateLimitGap), signal);
    lastRequestStartedAt = Date.now();
    endWait({ rate_limit_gap_ms: Math.max(0, normalGap, rateLimitGap) });
    return await request();
  } finally {
    // Only still open when the wait itself was aborted.
    endWait({ status: 'cancelled' });
    releaseQueue();
  }
}

function rememberRateLimit(response) {
  if (response.status !== 429) return;
  const retryAfter = response.headers?.get?.('retry-after');
  const retryAfterSeconds = Number(retryAfter);
  if (Number.isFinite(retryAfterSeconds)) {
    rateLimitUntil = Date.now() + Math.max(0, retryAfterSeconds * 1000);
    console.warn(
      `[Lyrics] LRCLIB rate limit received; pausing requests for ${retryAfterSeconds}s.`
    );
  }
}

function formatSeconds(value) {
  return Number.isFinite(Number(value)) ? `${Number(value).toFixed(2)}s` : 'unknown';
}

function trackLabel(track) {
  return `${track?.title || 'unknown track'} (${track?.id || track?.url || 'no id'})`;
}

function normalize(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\([^)]*(official|audio|video|lyrics?|visuali[sz]er|hq|hd|4k)[^)]*\)/gi, ' ')
    .replace(/\[[^\]]*(official|audio|video|lyrics?|visuali[sz]er|hq|hd|4k)[^\]]*\]/gi, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

// Tells apart why a track has no synchronized lyrics, from the assessed results of all searches.
function classifyMissingLyrics(attempts, plainMatch) {
  if (plainMatch) return 'plain-lyrics-only';
  const candidates = attempts.flatMap((attempt) => attempt.candidates);
  if (!candidates.length) return 'no-search-results';
  if (candidates.some(({ rejection }) => ['instrumental', 'no-lyrics'].includes(rejection)))
    return 'lyrics-unavailable';
  return 'no-compatible-candidate';
}

function classifyApiError(error) {
  if (error?.httpStatus === 429) return 'rate-limited';
  if (error?.httpStatus) return 'http-error';
  if (error?.name === 'TimeoutError') return 'timeout';
  return error instanceof SyntaxError ? 'invalid-response' : 'network-error';
}

function cacheKey(identity) {
  return [
    normalize(identity.artist),
    normalize(identity.title),
    Math.round(identity.duration || 0)
  ].join('|');
}

function readPersistentLyrics(track) {
  const libraryTrack = getTrackFromCache({ id: track?.id, titleSan: track?.titleSan });
  const parsed = getTrackLyrics(libraryTrack);
  if (parsed) return { hit: true, lines: parsed.lines.length ? parsed.lines : null, libraryTrack };
  return { hit: false, libraryTrack };
}

// Writes resolved lyrics to the library track with this ID, unless it already has some.
function storeLyrics(trackId, { ttml, sourceId }, trace) {
  if (!trackId || !ttml || readPersistentLyrics({ id: trackId }).hit) return;
  trace.measure(
    'lyrics_persist',
    () => updateTrackLyrics(trackId, { ttml, source: 'lrclib', sourceId }),
    (stored) => ({ stored })
  );
}

function rememberResult(key, result) {
  const now = Date.now();
  for (const [oldKey, { at }] of lyricsCache) {
    if (now - at >= FOUND_TTL_MS) lyricsCache.delete(oldKey);
  }
  lyricsCache.set(key, { result, at: now });
}

function untilAborted(promise, signal, onAborted) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      onAborted?.();
      reject(signal.reason);
    };
    if (signal.aborted) {
      promise.catch(() => {});
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

// Joins a running search for the same key. It is only cancelled once nobody waits for it.
function shareSearch(key, signal, start) {
  let search = activeSearches.get(key);
  if (!search) {
    const controller = new AbortController();
    search = { waiting: 0, controller };
    const forget = () => {
      if (activeSearches.get(key) === search) activeSearches.delete(key);
    };
    search.forget = forget;
    search.result = start(controller.signal).finally(forget);
    activeSearches.set(key, search);
  }
  search.waiting++;
  return untilAborted(search.result, signal, () => {
    if (--search.waiting) return;
    search.forget();
    search.controller.abort(signal.reason);
  });
}

// Finds a track's lyrics without writing anything to the library, which may not contain the
// track yet: { lines, ttml, sourceId, key }. lines is null without synchronized lyrics.
async function resolveLyrics(track, signal, trace = NOOP_TRACE) {
  const endCacheLookup = trace.start('lyrics_cache_lookup');
  const persistent = readPersistentLyrics(track);
  if (persistent.hit) {
    endCacheLookup({ cache: 'hit', source: 'library' });
    return { lines: persistent.lines };
  }
  const { identity, alternatives } = analyzeTrackIdentity(
    persistent.libraryTrack || track,
    getArtistDirectory()
  );
  const key = `${track?.id || ''}|${cacheKey(identity)}`;
  debugLog('[Lyrics] Track metadata resolved for search:', {
    sourceTrack: trackLabel(track),
    rawTitle: track?.title || null,
    rawArtist: track?.artist || null,
    rawUploader: track?.uploader || null,
    rawAlbum: track?.album || null,
    rawDuration: track?.duration || null,
    searchIdentity: identity,
    cacheKey: key
  });

  const cached = lyricsCache.get(key);
  // Missing/corrupt stored lyrics must refetch even after an earlier successful lookup.
  if (!persistent.libraryTrack && cached && Date.now() - cached.at < FOUND_TTL_MS) {
    endCacheLookup({ cache: 'hit', source: 'memory' });
    return cached.result;
  }
  if (cached && !cached.result.lines && Date.now() - cached.at < MISSING_TTL_MS) {
    endCacheLookup({ cache: 'hit', source: 'memory-negative' });
    return cached.result;
  }
  endCacheLookup({ cache: 'miss' });
  // Without a title no search result could be matched to the track.
  if (!normalize(identity.title)) {
    console.warn('[Lyrics Diagnostics] No song title could be derived; nothing was searched.', {
      sourceTrack: trackLabel(track),
      failure: 'identity-not-parsed',
      searchVersion: LYRICS_SEARCH_VERSION
    });
    return { lines: null };
  }
  if (activeSearches.has(key)) trace.event('lyrics_search_shared');
  return shareSearch(key, signal, async (sharedSignal) => {
    const source = persistent.libraryTrack || track;
    const request = { track, source, identity, alternatives, key };
    const result = await searchLrclib(request, sharedSignal, trace);
    rememberResult(key, result);
    return result;
  });
}

async function searchLrclib({ track, source, identity, alternatives, key }, signal, trace) {
  const attempts = [];
  let searchCount = 0;
  const search = async (searchIdentity, label) => {
    const details = { attempt: ++searchCount, search: label };
    const url = new URL(LRCLIB_SEARCH_URL);
    if (searchIdentity.query) {
      url.searchParams.set('q', searchIdentity.query);
    } else {
      url.searchParams.set('track_name', searchIdentity.title);
      if (searchIdentity.artist) url.searchParams.set('artist_name', searchIdentity.artist);
      if (searchIdentity.album) url.searchParams.set('album_name', searchIdentity.album);
    }

    debugLog(`[Lyrics] Queued LRCLIB request (${label}):`, url.toString());
    let requestElapsedMs = null;
    let endRequest = () => {};
    const performRequest = async () => {
      endRequest = trace.start('lyrics_api', details);
      debugLog(`[Lyrics] Requesting LRCLIB (${label}):`, url.toString());
      const requestStartedAt = Date.now();
      const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const result = await fetch(url, {
        signal: combinedSignal,
        headers: {
          'User-Agent': 'discordmusicbot/1.0.0 (Discord music bot; LRCLIB lyrics integration)'
        }
      });

      requestElapsedMs = Date.now() - requestStartedAt;
      debugLog(
        `[Lyrics] LRCLIB ${label} search responded HTTP ${result.status} in ${requestElapsedMs}ms.`
      );
      rememberRateLimit(result);
      return result;
    };

    let response;
    let responseBody;
    try {
      response = await scheduleLrclibRequest(
        performRequest,
        signal,
        trace.start('lyrics_queue_wait', details)
      );
      if (!response.ok)
        throw Object.assign(new Error(`LRCLIB returned HTTP ${response.status}`), {
          httpStatus: response.status
        });
      responseBody = await response.json();
      endRequest({ http: response.status });
    } catch (error) {
      endRequest({ ...describeError(error), http: response?.status });
      // The caller reports how far the search got; errors are never cached as missing lyrics.
      if (error && typeof error === 'object') error.lyricsAttempts = attempts;
      throw error;
    }
    const candidates = [];
    if (Array.isArray(responseBody)) {
      // LRCLIB returns at most 20 results, all of which are considered for selection.
      for (const candidate of responseBody) {
        const { rejection, score: scores } = assessCandidate(candidate, identity, alternatives);
        candidates.push({
          id: candidate?.id ?? null,
          trackName: candidate?.trackName ?? null,
          artistName: candidate?.artistName ?? null,
          albumName: candidate?.albumName ?? null,
          duration: candidate?.duration ?? null,
          durationDifference: scores.durationDifference,
          hasSyncedLyrics: Boolean(candidate?.syncedLyrics?.trim()),
          hasPlainLyrics: Boolean(candidate?.plainLyrics?.trim()),
          score: Number(scores.total.toFixed(2)),
          rejection
        });
      }
    } else {
      console.warn('[Lyrics] Malformed LRCLIB response: expected an array.', {
        receivedType: typeof responseBody
      });
    }
    attempts.push({
      label,
      url: url.toString(),
      httpStatus: response.status,
      elapsedMs: requestElapsedMs,
      resultCount: Array.isArray(responseBody) ? responseBody.length : null,
      candidates
    });
    return responseBody;
  };

  let match = null;
  let body = null;
  let searchesAfterPlainMatch = 1;
  for (const { label, ...query } of buildSearchQueries(identity, alternatives)) {
    // A result that failed only on version, duration or text already confirmed this reading.
    const confirmed = attempts.some((attempt) =>
      attempt.candidates.some(
        ({ rejection }) => !['title', 'artist', 'malformed'].includes(rejection)
      )
    );
    if (label === 'alternative reading' && confirmed) continue;
    if (match && searchesAfterPlainMatch-- <= 0) break;
    body = await search(query, label);
    const found = selectBestResult(body, identity, alternatives);
    if (found && (!match || isSynced(found))) match = found;
    if (isSynced(match)) break;
  }

  const lines = match ? parseLrc(match.syncedLyrics) : [];

  if (!lines.length) {
    console.warn('[Lyrics Diagnostics] No candidate with synced lyrics was selected.', {
      sourceTrack: trackLabel(track),
      failure: classifyMissingLyrics(attempts, match),
      rawMetadata: {
        title: track?.title || null,
        displayTitle: track?.displayTitle || null,
        artist: track?.artist || null,
        uploader: track?.uploader || null,
        album: track?.album || null,
        duration: track?.duration || null,
        url: track?.url || null
      },
      parsedIdentity: identity,
      alternativeReadings: alternatives,
      cacheKey: key,
      searchVersion: LYRICS_SEARCH_VERSION,
      attempts: attempts.map((attempt) => ({
        ...attempt,
        candidates: attempt.candidates.slice(0, 10)
      })),
      finalResultCount: Array.isArray(body) ? body.length : null,
      selectedPlainLyricsId: match?.id ?? null
    });
  } else {
    debugLog('[Lyrics] Selected LRCLIB candidate:', {
      id: match.id ?? null,
      trackName: match.trackName,
      artistName: match.artistName,
      albumName: match.albumName,
      duration: match.duration,
      score: Number(scoreCandidate(match, identity).total.toFixed(2)),
      parsedLines: lines.length,
      firstTimestamp: formatSeconds(lines[0].timestamp),
      lastTimestamp: formatSeconds(lines.at(-1).timestamp)
    });
  }

  let ttml = null;
  try {
    ttml = createTtml(match, source.duration, { language: source.language || source.lang });
  } catch (error) {
    console.warn('[Lyrics] Lyrics cannot be stored:', error.message);
  }
  return { lines: lines.length ? lines : null, ttml, sourceId: match?.id, key };
}

// Finds the lyrics of a track that is playing, and stores them when it is in the library.
async function fetchSyncedLyrics(track, signal, trace = NOOP_TRACE) {
  const result = await resolveLyrics(track, signal, trace);
  storeLyrics(track?.id, result, trace);
  return result.lines;
}

// Starts finding lyrics while the audio is still downloading. `track` may be a promise. Nothing
// is stored until keep() confirms that the track itself was; discard() drops the lyrics.
function prepareLyrics(track, trace = NOOP_TRACE) {
  const controller = new AbortController();
  const { signal } = controller;
  const end = trace.start('lyrics_prepare');
  let failed = false;
  let kept = false;
  const resolved = Promise.resolve(track).then((known) => {
    signal.throwIfAborted();
    return resolveLyrics(known, signal, trace);
  });
  resolved.then(
    ({ lines }) => end({ synced: Boolean(lines) }),
    (error) => {
      failed = true;
      end(describeError(error));
    }
  );
  return {
    // Call with the queued track once it is in the library. The write happens later, not here.
    keep(storedTrack) {
      kept = true;
      const lines = resolved.then((result) => {
        storeLyrics(storedTrack.id, result, trace);
        return result.lines;
      });
      lines.catch(() => {});
      preparedLyrics.set(storedTrack, { lines, hasFailed: () => failed });
    },
    discard() {
      if (kept) return;
      controller.abort();
      resolved.then(({ key }) => lyricsCache.delete(key)).catch(() => {});
    }
  };
}

// What a request prepared for this track, once. A failed search is repeated instead.
function takePreparedLyrics(track) {
  const prepared = preparedLyrics.get(track);
  preparedLyrics.delete(track);
  return prepared?.hasFailed() ? null : prepared?.lines;
}

function getPlaybackPosition(session) {
  const playbackDuration = session?.player?.state?.resource?.playbackDuration;
  if (Number.isFinite(playbackDuration)) return Math.max(0, playbackDuration / 1000);

  if (!session?.trackStartedAt) return 0;
  const pausedAt = session.isPaused && session.pausedAt ? session.pausedAt : Date.now();
  return Math.max(0, (pausedAt - session.trackStartedAt - (session.pausedDurationMs || 0)) / 1000);
}

function getLyricsPosition(session) {
  return Math.max(
    0,
    getPlaybackPosition(session) + (Number(session?.currentTrack?.lyricsOffset) || 0)
  );
}

function findActiveLineIndex(lines, position) {
  let low = 0;
  let high = lines.length - 1;
  let answer = -1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (lines[middle].timestamp <= position) {
      answer = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return answer;
}

function abortableWait(session, generation, milliseconds, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      if (session.lyricsWake === finish && session.lyricsGeneration === generation) {
        session.lyricsWake = null;
      }
      resolve();
    };
    const timer = setTimeout(finish, Math.max(10, Math.min(milliseconds, MAX_SLEEP_MS)));
    session.lyricsWake = finish;
    signal.addEventListener('abort', finish, { once: true });
  });
}

function isWorkerCurrent(session, track, playbackGeneration, lyricsGeneration) {
  return (
    session.lyricsEnabled &&
    session.currentTrack === track &&
    session.playbackGeneration === playbackGeneration &&
    session.lyricsGeneration === lyricsGeneration
  );
}

function stopLyricsWorker(session) {
  if (!session) return;
  const hadActiveWorker = Boolean(session.lyricsAbortController || session.lyricsTask);
  session.lyricsGeneration = (session.lyricsGeneration || 0) + 1;
  session.lyricsAbortController?.abort();
  session.lyricsAbortController = null;
  session.lyricsWake?.();
  session.lyricsWake = null;
  session.lyricsTask = null;
  // Every track change passes here, so the next track never inherits these lyrics.
  session.lyricsPlainText = null;
  session.lyricsLines = null;
  session.currentLyricIndex = -1;
  if (hadActiveWorker) {
    debugLog(`[Lyrics] Worker cancelled. New lyrics generation: ${session.lyricsGeneration}.`);
  }
}

function wakeLyricsWorker(session) {
  session?.lyricsWake?.();
}

async function runLyricsWorker(
  session,
  track,
  playbackGeneration,
  lyricsGeneration,
  signal,
  trace = NOOP_TRACE
) {
  let lines;
  const endLyrics = trace.start('lyrics');
  try {
    const prepared = takePreparedLyrics(track);
    lines = await (prepared
      ? untilAborted(prepared, signal)
      : fetchSyncedLyrics(track, signal, trace));
    endLyrics({
      status: signal.aborted ? 'cancelled' : 'ok',
      synced: Boolean(lines),
      prepared: Boolean(prepared)
    });
  } catch (error) {
    endLyrics(signal.aborted ? { status: 'cancelled' } : describeError(error));
    if (signal.aborted) {
      debugLog(`[Lyrics] LRCLIB request/worker aborted for ${trackLabel(track)}.`);
      return;
    }
    if (!isWorkerCurrent(session, track, playbackGeneration, lyricsGeneration)) {
      debugLog(`[Lyrics] Ignoring stale LRCLIB result for ${trackLabel(track)}.`);
      return;
    }
    console.warn('[Lyrics Diagnostics] LRCLIB request failed.', {
      sourceTrack: trackLabel(track),
      rawMetadata: {
        title: track?.title || null,
        displayTitle: track?.displayTitle || null,
        artist: track?.artist || null,
        uploader: track?.uploader || null,
        album: track?.album || null,
        duration: track?.duration || null,
        url: track?.url || null
      },
      parsedIdentity: parseTrackIdentity(track),
      failure: 'api-error',
      apiError: classifyApiError(error),
      attempts: error?.lyricsAttempts?.map(({ label, httpStatus, resultCount }) => ({
        label,
        httpStatus,
        resultCount
      })),
      errorName: error?.name,
      errorMessage: error?.message,
      errorCause: error?.cause?.message || null
    });
    showLyricsFailed(session, playbackGeneration);
    return;
  }

  if (!isWorkerCurrent(session, track, playbackGeneration, lyricsGeneration)) {
    debugLog(`[Lyrics] Ignoring fetched lyrics because playback changed: ${trackLabel(track)}.`);
    return;
  }
  if (!lines) {
    const local = getTrackFromCache({ id: track?.id, titleSan: track?.titleSan });
    const plain = getTrackLyrics(local);
    if (plain?.plainLyrics && !plain.lines.length) {
      session.lyricsStatus = 'plain';
      session.lyricsPlainText = plain.plainLyrics;
      session.lyricsLines = null;
      session.lyricsInteraction = null;
      await require('./playerUiService').requestPlayerUpdate(session, {
        expectedPlaybackGeneration: playbackGeneration
      });
      return;
    }
    console.warn(`[Lyrics] Giving up for ${trackLabel(track)}: no synchronized lyrics available.`);
    hideLyrics(session, playbackGeneration, 'unavailable', 'Lyrics unavailable.');
    return;
  }

  session.lyricsInteraction = null;
  session.lyricsStatus = 'synced';
  session.lyricsLines = lines;
  session.currentLyricIndex = -1;
  let lastSentIndex = -1;
  debugLog('[Lyrics] Synchronization started.', {
    track: trackLabel(track),
    playbackGeneration,
    lyricsGeneration,
    currentPosition: formatSeconds(getPlaybackPosition(session)),
    lineCount: lines.length
  });
  while (isWorkerCurrent(session, track, playbackGeneration, lyricsGeneration) && !signal.aborted) {
    const position = getLyricsPosition(session);
    const activeIndex = findActiveLineIndex(lines, position);

    if (activeIndex !== lastSentIndex) {
      lastSentIndex = activeIndex;
      session.currentLyricIndex = activeIndex;
      try {
        await require('./playerUiService').requestPlayerUpdate(session, {
          expectedPlaybackGeneration: playbackGeneration
        });
      } catch (error) {
        console.warn('[Lyrics] Could not update player UI:', error.message);
      }
    }

    if (lastSentIndex >= lines.length - 1) return;
    const nextIndex = Math.max(0, lastSentIndex + 1);
    const delayMs = session.isPaused
      ? MAX_SLEEP_MS
      : Math.max(10, (lines[nextIndex].timestamp - getLyricsPosition(session)) * 1000);
    await abortableWait(session, lyricsGeneration, delayMs, signal);
  }
}

// Only this track goes without lyrics: whether they are enabled is the user's choice.
function hideLyrics(session, playbackGeneration, status, notice) {
  session.lyricsStatus = status;
  session.lyricsLines = null;
  session.currentLyricIndex = -1;
  require('./playerUiService')
    .requestPlayerUpdate(session, { expectedPlaybackGeneration: playbackGeneration })
    .catch(() => {});
  notifyLyricsUnavailable(session, notice);
}

function showLyricsFailed(session, playbackGeneration) {
  hideLyrics(session, playbackGeneration, 'failed', 'Lyrics could not be loaded for this track.');
}

function startLyricsWorker(session, trace) {
  if (!session?.lyricsEnabled || !session.currentTrack) return;
  stopLyricsWorker(session);

  const track = session.currentTrack;
  const playbackGeneration = session.playbackGeneration;
  const lyricsGeneration = session.lyricsGeneration;
  const controller = new AbortController();
  session.lyricsStatus = 'loading';
  debugLog('[Lyrics] Starting worker.', {
    track: trackLabel(track),
    playbackGeneration,
    lyricsGeneration,
    playbackPosition: formatSeconds(getPlaybackPosition(session))
  });
  session.lyricsAbortController = controller;
  session.lyricsTask = runLyricsWorker(
    session,
    track,
    playbackGeneration,
    lyricsGeneration,
    controller.signal,
    trace
  )
    .catch((error) => {
      // Nothing awaits the worker, so this is the last place that can contain its errors.
      console.warn('[Lyrics] Worker failed; playback is unaffected.', {
        guildId: session.guildId,
        sourceTrack: trackLabel(track),
        playbackGeneration,
        errorName: error?.name,
        errorMessage: error?.message,
        stack: error?.stack
      });
      if (isWorkerCurrent(session, track, playbackGeneration, lyricsGeneration)) {
        showLyricsFailed(session, playbackGeneration);
      }
    })
    .finally(() => {
      if (session.lyricsGeneration === lyricsGeneration) session.lyricsTask = null;
    });
}

function notifyLyricsUnavailable(session, content) {
  const interaction = session?.lyricsInteraction;
  session.lyricsInteraction = null;
  if (!interaction) return;
  interaction.followUp({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
}

function enableLyrics(session, channel, interaction = null) {
  debugLog(`[Lyrics] Enabled for ${trackLabel(session?.currentTrack)}.`);
  session.lyricsEnabled = true;
  session.lyricsChannel = channel;
  session.lyricsInteraction = interaction;
  startLyricsWorker(session);
  require('./playerUiService')
    .requestPlayerUpdate(session, { force: true })
    .catch(() => {});
}

function disableLyrics(session) {
  debugLog(`[Lyrics] Disabled for ${trackLabel(session?.currentTrack)}.`);
  session.lyricsEnabled = false;
  session.lyricsInteraction = null;
  stopLyricsWorker(session);
  require('./playerUiService')
    .requestPlayerUpdate(session, { force: true })
    .catch(() => {});
}

module.exports = {
  disableLyrics,
  enableLyrics,
  findActiveLineIndex,
  getLyricsPosition,
  getPlaybackPosition,
  fetchSyncedLyrics,
  parseLrc,
  parseTrackIdentity,
  prepareLyrics,
  selectBestResult,
  startLyricsWorker,
  stopLyricsWorker,
  wakeLyricsWorker
};
