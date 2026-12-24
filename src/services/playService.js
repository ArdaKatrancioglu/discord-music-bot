// playService.js

const { performance } = require('perf_hooks');
const { sanitizeTitle, formatTrackName } = require('../utils/titleUtils');
const {
  findTrackByVideoId,
  getTrackFromCache,
  addTrackToCache,
  listAllCachedTracksUnique
} = require('../core/musicIndex');
const { ensureSession } = require('../core/sessionManager');
const {
  classifyMetadataError,
  extractYouTubeVideoId,
  fetchMetadataWithFallback
} = require('../core/youtubeMetadata');
const { detectIfPlaylist, handlePlaylist } = require('./playlistService');
const { getBoundVoiceTarget, setBoundVoiceTarget } = require('./messageContextService');
const { queueTrackIntoSession } = require('./cacheService');
const { downloadTrack } = require('./downloadService');
const { isSpotifyPlaylistUrl, handleSpotifyPlaylist } = require('./spotifyPlaylistService');
const { searchCachedMusic } = require('./cacheSearchService');
const { RepeatedQueryTracker } = require('./repeatedQueryService');
const {
  recordCacheHit,
  recordDownloadAttempt,
  recordDownloadPipeline,
  recordMetadataAttempt,
  recordMetadataPipeline,
  recordPlayOutcome,
  recordPlayRequest
} = require('./analyticsService');
const { attachTrace, createTrace } = require('./perfService');
const { findCatalogSong } = require('./musicCatalogService');
const { StatusMessage } = require('./statusMessage');
const { followTrackCompletion, startTrackCompletion } = require('./trackCompletionService');
const { normalizeTrack } = require('../core/libraryMigration');

const repeatedQueries = new RepeatedQueryTracker();
async function handlePlayRequest(client, message, query, { receivedAt } = {}) {
  const trace = createTrace({ receivedAt });
  trace.event('request_received', {
    origin: receivedAt === undefined ? 'autoplay' : 'command'
  });
  const status = new StatusMessage(message, trace);
  try {
    return await processPlayRequest(client, message, query, trace, status);
  } catch (error) {
    trace.abort('unhandled-error');
    throw error;
  } finally {
    // Playback no longer depends on this; it only removes progress left by an unexpected error.
    status.close();
    await status.settled();
  }
}

// A watch link without a playlist parameter can only be a single video.
function mayBePlaylist(url) {
  if (!/youtube\.com|youtu\.be/.test(url)) return false;
  return !extractYouTubeVideoId(url) || /[?&]list=/.test(url);
}

async function processPlayRequest(client, message, query, trace, status) {
  const requestStartedAt = performance.now();
  const queryIsUrl = /^(https?:\/\/|www\.)/i.test(query);
  const endValidation = trace.start('request_validation', { type: queryIsUrl ? 'url' : 'search' });
  let playOutcomeRecorded = false;
  const finishPlayRequest = ({ outcome, source, reason }) => {
    if (playOutcomeRecorded) return;
    playOutcomeRecorded = true;
    recordPlayOutcome({
      outcome,
      source,
      reason,
      durationMs: performance.now() - requestStartedAt
    });
    // A successful request is only queued here; its trace ends when the player starts.
    if (outcome === 'success') return;
    endValidation(outcome === 'failure' ? { status: 'failed', reason } : {});
    trace.finish(outcome, { source, reason });
  };
  recordPlayRequest({ type: queryIsUrl ? 'url' : 'search' });
  const requester = {
    id: message.author.id,
    name: message.member?.displayName || message.author.globalName || message.author.username
  };

  if (isSpotifyPlaylistUrl(query)) {
    finishPlayRequest({ outcome: 'delegated', source: 'spotify-playlist' });
    return handleSpotifyPlaylist(client, message, query);
  }

  let targetGuildId, targetChannelId;

  if (message.guild) {
    const vc = message.member?.voice?.channel;
    if (!vc) {
      finishPlayRequest({ outcome: 'failure', reason: 'no-voice-channel' });
      return message.reply('Join a voice channel first.');
    }

    targetGuildId = vc.guild.id;
    targetChannelId = vc.id;

    setBoundVoiceTarget(message.author.id, {
      guildId: targetGuildId,
      channelId: targetChannelId
    });
  } else {
    const pref = getBoundVoiceTarget(message.author.id);
    if (!pref) {
      finishPlayRequest({ outcome: 'failure', reason: 'no-bound-voice-channel' });
      return message.reply('Link a voice channel with `!bind` on the server first.');
    }

    targetGuildId = pref.guildId;
    targetChannelId = pref.channelId;
  }

  const guild = client.guilds.cache.get(targetGuildId);
  if (!guild) {
    finishPlayRequest({ outcome: 'failure', reason: 'guild-not-found' });
    return message.reply('This server isn’t available.');
  }

  endValidation();
  const session = trace.measure('session_init', () =>
    ensureSession(targetGuildId, targetChannelId, guild.voiceAdapterCreator, trace)
  );
  session.lastChannel = message.channel;
  session.autoplayClient = client;
  session.autoplayMessage = message;
  // Stopping the session cancels the request, whatever it is doing at that moment.
  const generationAtStart = session.downloadGeneration || 0;
  const isCancelled = () => (session.downloadGeneration || 0) !== generationAtStart;
  const cancel = (reason) => {
    finishPlayRequest({ outcome: 'cancelled', reason });
    status.close();
  };

  const repeatState = queryIsUrl
    ? { shouldTryYouTubeAlternative: false, excludedVideoIds: new Set() }
    : repeatedQueries.begin(message.author.id, query);

  function enqueue(track, { outcomeSource, onQueued }) {
    attachTrace(track, trace);
    const queuedMessage = () => `Added to queue · ${formatTrackName(track)}`;
    followTrackCompletion(track, () => {
      if (session.currentTrack !== track) {
        // The queue message was sent with the plain video title.
        if (!startedImmediately) status.update(queuedMessage());
        return;
      }
      require('./playerUiService')
        .requestPlayerUpdate(session, { expectedPlaybackGeneration: session.playbackGeneration })
        .catch(() => {});
    });
    const { startedImmediately } = queueTrackIntoSession(session, targetGuildId, track);
    onQueued?.();
    finishPlayRequest({ outcome: 'success', source: outcomeSource });
    if (!queryIsUrl) repeatedQueries.markServed(message.author.id, query, track);
    status.close(startedImmediately ? null : queuedMessage());
  }

  function useCachedTrack(cached, { meta = null, matchSource = 'exact' } = {}) {
    trace.setCacheHit(true);
    trace.setTrack(cached);
    if (!meta) trace.skip(['external_search', 'metadata'], 'cache-hit');
    trace.skip(['audio_ready', 'music_enrichment'], 'cache-hit');
    trace.skip('index_sync', 'cache-hit', { phase: 'new-track' });
    // The library may hold another recording of the song, with its own duration.
    const missingDuration = !cached.duration && meta?.id === cached.id && meta.duration;
    if (missingDuration) cached.duration = meta.duration;
    else trace.skip('library_persist', 'cache-hit');
    const track = {
      ...cached,
      source: 'cache',
      displayTitle: cached.title,
      artist: cached.artist || null,
      uploader: meta?.uploader || cached.uploader || null,
      album: cached.album || null,
      thumbnail: meta?.thumbnail || cached.thumbnail || null,
      requester
    };
    enqueue(track, {
      outcomeSource: 'cache',
      onQueued: () => recordCacheHit({ source: matchSource })
    });
    if (missingDuration) {
      try {
        trace.background().measure('library_persist', () => addTrackToCache(cached));
      } catch (error) {
        console.warn('[Library] Could not save the track duration:', error.message);
      }
    }
  }

  // YouTube URLs carry the stable cache key. Avoid yt-dlp entirely on an ID hit.
  const urlVideoId = queryIsUrl ? extractYouTubeVideoId(query) : null;
  if (urlVideoId) {
    const cachedById = trace.measure(
      'cache_lookup',
      () => findTrackByVideoId(urlVideoId),
      (found) => ({ cache: found ? 'hit' : 'miss' }),
      { lookup: 'youtube-id' }
    );
    if (cachedById) {
      trace.skip('lexical_search', 'cache-hit');
      useCachedTrack(cachedById, { matchSource: 'youtube-id' });
      return;
    }
  }

  if (mayBePlaylist(query)) {
    try {
      const isPlaylist = await trace.measure(
        'playlist_check',
        () => detectIfPlaylist(query),
        (found) => ({ playlist: found })
      );
      if (isPlaylist) {
        finishPlayRequest({ outcome: 'delegated', source: 'youtube-playlist' });
        return handlePlaylist(client, message, query);
      }
    } catch (e) {
      console.error('Playlist kontrol hatası:', e);
    }
  }

  // Retrieve and rerank local title/artist matches before searching YouTube.
  if (!queryIsUrl && !repeatState.shouldTryYouTubeAlternative) {
    try {
      const cacheSearch = await trace.measure(
        'lexical_search',
        () => searchCachedMusic(query, listAllCachedTracksUnique(), trace),
        (result) => ({
          cache: result.track ? 'hit' : 'miss',
          source: result.source,
          score: Number.isFinite(result.score) ? result.score.toFixed(3) : null
        })
      );
      if (isCancelled()) return cancel('session-stopped-during-search');
      if (cacheSearch.track) {
        useCachedTrack(cacheSearch.track, { matchSource: cacheSearch.source });
        return;
      }
    } catch (error) {
      // An unavailable local search index must not break normal YouTube search.
      console.warn('[Lexical Search] Falling back to YouTube:', error.message);
    }
  } else {
    trace.skip('lexical_search', queryIsUrl ? 'url-request' : 'repeated-query');
  }

  if (isCancelled()) return cancel('session-stopped-during-search');
  trace.setCacheHit(false);
  status.show('Finding the track…');

  const excludedVideoIds = new Set(repeatState.excludedVideoIds);
  const isExcluded = (id) =>
    excludedVideoIds.has(id) || excludedVideoIds.has(findTrackByVideoId(id)?.id);

  // Songs come from the YouTube Music catalog, which already has their verified metadata.
  async function searchCatalog() {
    try {
      const song = await trace.measure(
        'external_search',
        () => findCatalogSong(query, { isExcluded, trace }),
        (found) => ({ matched: Boolean(found) }),
        { provider: 'youtube-music' }
      );
      if (!song) return null;
      const { title, artist, artworkUrl, musicId } = song.metadata;
      return {
        id: musicId,
        title: `${artist} - ${title}`,
        url: `https://www.youtube.com/watch?v=${musicId}`,
        duration: song.duration,
        uploader: null,
        thumbnail: artworkUrl,
        song
      };
    } catch (error) {
      console.warn('[YouTube Music] Search failed, using YouTube:', error.message);
      return null;
    }
  }

  // Direct links, videos outside the catalog and catalog outages.
  async function fetchVideoMetadata() {
    const startedAt = performance.now();
    const input = queryIsUrl
      ? query
      : `${excludedVideoIds.size ? 'ytsearch10' : 'ytsearch1'}:${query}`;
    // yt-dlp searches and extracts metadata in one process, so the two cannot be timed separately.
    const endMetadata = trace.start('metadata', { includes_search: !queryIsUrl });
    let attempts = 0;
    try {
      const result = await fetchMetadataWithFallback(input, {
        excludeVideoIds: excludedVideoIds,
        trace,
        onAttempt: (attempt) => {
          recordMetadataAttempt({
            useCookies: attempt.useCookies,
            success: attempt.success,
            durationMs: attempt.durationMs,
            classification: attempt.classification
          });
          trace.record('metadata_attempt', attempt.durationMs, {
            status: attempt.success ? 'ok' : 'failed',
            attempt: ++attempts,
            with_cookies: attempt.useCookies,
            error: attempt.classification
          });
        }
      });
      endMetadata({ attempts });
      recordMetadataPipeline({
        success: true,
        durationMs: performance.now() - startedAt,
        usedCookieFallback: result.usedCookieFallback
      });
      const { metadata } = result;
      // fetchMetadata names these the other way around: `title` holds the video id.
      return {
        id: metadata.title,
        title: metadata.id,
        url: metadata.url,
        duration: metadata.duration || null,
        uploader: metadata.uploader || null,
        thumbnail: metadata.thumbnail || null,
        song: null
      };
    } catch (error) {
      endMetadata({ status: 'failed', attempts, error: classifyMetadataError(error) });
      recordMetadataPipeline({
        success: false,
        durationMs: performance.now() - startedAt,
        usedCookieFallback: Boolean(error.usedCookieFallback),
        classification: classifyMetadataError(error)
      });
      console.error('[Metadata Error]', error);
      return null;
    }
  }

  async function downloadAudio({ id, title, url }) {
    const startedAt = performance.now();
    const endAudioReady = trace.start('audio_ready');
    const titleSan = sanitizeTitle(title);
    let attempts = 0;
    try {
      const result = await downloadTrack({
        id,
        titleSan,
        url,
        filenameTemplate: `${id}_${titleSan}.%(ext)s`,
        trace,
        onRetry: ({ failedAttempt }) => {
          console.warn('[Download Retry]', failedAttempt);
          if (!isCancelled()) status.show('Taking a little longer. Trying again…');
        },
        onAttempt: (attempt) => {
          recordDownloadAttempt({
            useCookies: attempt.useCookies,
            strategyKey: attempt.strategyKey,
            strategyName: attempt.strategy,
            success: attempt.success,
            durationMs: attempt.durationMs,
            bytes: attempt.bytes,
            classification: attempt.classification
          });
          trace.record('download_attempt', attempt.durationMs, {
            status: attempt.success ? 'ok' : 'failed',
            attempt: ++attempts,
            strategy: attempt.strategyKey,
            with_cookies: attempt.useCookies,
            bytes: attempt.bytes,
            error: attempt.classification
          });
        }
      });
      endAudioReady({ attempts });
      recordDownloadPipeline({
        success: true,
        durationMs: performance.now() - startedAt,
        attemptCount: result.attemptHistory.length,
        usedCookieFallback: result.attemptHistory.some((attempt) => attempt.useCookies)
      });
      return result.filePath;
    } catch (error) {
      endAudioReady({ status: 'failed', attempts, error: error.classification || 'unknown' });
      recordDownloadPipeline({
        success: false,
        durationMs: performance.now() - startedAt,
        attemptCount: error.attemptHistory?.length || error.attempts?.length || 0,
        usedCookieFallback: Boolean(error.attemptHistory?.some((attempt) => attempt.useCookies)),
        classification: error.classification || 'unknown'
      });
      console.error(`❌ [Download Error] yt-dlp exited with code ${error.code}`);
      console.error('----- STDERR -----');
      console.error((error.stderrData || '').trim());
      console.error('----- STDOUT -----');
      console.error((error.stdoutData || '').trim());
      console.error('------------------');
      throw error;
    }
  }

  let meta = null;
  if (queryIsUrl) trace.skip('external_search', 'url-request');
  else meta = await searchCatalog();
  if (meta) trace.skip('metadata', 'catalog-match');

  let filePath;
  while (!filePath) {
    if (isCancelled()) return cancel('session-stopped-during-search');
    meta ||= await fetchVideoMetadata();
    if (isCancelled()) return cancel('session-stopped-during-search');
    if (!meta) {
      finishPlayRequest({ outcome: 'failure', reason: 'metadata-failed' });
      status.close('Couldn’t find this track. Try another title or link.');
      return;
    }

    trace.setTrack(meta);
    const cached = trace.measure(
      'cache_lookup',
      () => findTrackByVideoId(meta.id),
      (found) => ({ cache: found ? 'hit' : 'miss' }),
      { lookup: 'after-metadata' }
    );
    if (cached) {
      useCachedTrack(cached, { meta });
      return;
    }

    status.show('Preparing the track…');
    try {
      filePath = await downloadAudio(meta);
    } catch (error) {
      if (isCancelled()) return cancel('session-stopped-during-download');
      if (!meta.song || error.classification === 'storage') {
        finishPlayRequest({ outcome: 'failure', reason: 'download-failed' });
        status.close('Couldn’t play this track. Try another link.');
        return;
      }
      // Catalog recordings can be unavailable where a regular video of the song is not.
      excludedVideoIds.add(meta.id);
      meta = null;
    }
  }
  if (isCancelled()) return cancel('session-stopped-during-download');

  const { song } = meta;
  const libraryTrack = normalizeTrack({
    id: meta.id,
    title: meta.title,
    videoTitle: meta.title,
    titleSan: sanitizeTitle(meta.title),
    filePath,
    url: meta.url,
    duration: meta.duration,
    displayTitle: meta.title,
    thumbnail: meta.thumbnail,
    ...(song && { ...song.metadata, metadataSource: 'youtube-music' })
  });
  // Another request may have finished the same song first; keep what it already saved.
  const saved = getTrackFromCache({ id: meta.id });
  // Saving, indexing and optional metadata continue after the track is queued.
  if (!saved) startTrackCompletion(libraryTrack, { song, trace });
  enqueue(
    { ...libraryTrack, ...saved, source: 'download', uploader: meta.uploader, requester },
    { outcomeSource: 'download' }
  );
}

module.exports = {
  handlePlayRequest
};
