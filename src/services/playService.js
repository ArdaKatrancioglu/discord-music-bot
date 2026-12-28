// playService.js

const { performance } = require('perf_hooks');
const { sanitizeTitle } = require('../utils/titleUtils');
const { formatTrackLinks } = require('../utils/discordText');
const {
  getTrackFromCache,
  addTrackToCache,
  listAllCachedTracksUnique
} = require('../core/musicIndex');
const { ensureSession } = require('../core/sessionManager');
const {
  classifyMetadataError,
  classifyYouTubeUrl,
  extractYouTubeVideoId,
  fetchMetadataWithFallback
} = require('../core/youtubeMetadata');
const { detectIfPlaylist, handlePlaylist } = require('./playlistService');
const { getBoundVoiceTarget, setBoundVoiceTarget } = require('./messageContextService');
const { queueTrackIntoSession } = require('./cacheService');
const { downloadTrack } = require('./downloadService');
const { isSpotifyPlaylistUrl, handleSpotifyPlaylist } = require('./spotifyPlaylistService');
const { indexCachedTrack, searchCachedMusic } = require('./cacheSearchService');
const {
  recordCacheHit,
  recordDownloadAttempt,
  recordDownloadPipeline,
  recordMetadataAttempt,
  recordMetadataPipeline,
  recordPlayOutcome,
  recordPlayRequest,
  recordSearch
} = require('./analyticsService');
const { attachTrace, createTrace } = require('./perfService');
const { prepareLyrics } = require('./lyricsService');
const { createStatusMessage } = require('./statusMessageService');
const { scheduleEmbedding } = require('./embeddingService');
const { markAutoplayTrack } = require('./autoplayRuntimeService');

const { getDatabase } = require('../database/store');
const { MusicMetadataRepository } = require('../database/musicMetadataRepository');
const { normalizeTrack } = require('../core/trackModel');
const { uploaderProfileUrl } = require('../core/profileLinks');
const { YouTubeMusicResolver, applyMusicMetadata } = require('../core/youtubeMusicMetadata');
const musicResolver = new YouTubeMusicResolver({
  cache: new MusicMetadataRepository(getDatabase())
});

// The channel that uploaded the video, kept apart from the track's artists.
function uploaderFields(meta) {
  if (!meta?.uploader || !uploaderProfileUrl(meta)) return {};
  return {
    uploader: meta.uploader,
    uploaderId: meta.uploaderId || null,
    uploaderUrl: uploaderProfileUrl(meta)
  };
}

// With `prefetch`, the track is prepared for an existing session without touching the voice
// connection or the text channel, and handed to prefetch.deliver() instead of the queue. It is
// { session, guildId, trace, isCurrent, deliver }; work stops once isCurrent() returns false.
// `autoplay` is { selection, reused } when autoplay chose the song.
async function handlePlayRequest(
  client,
  message,
  query,
  { receivedAt, prefetch, autoplay } = {}
) {
  const trace = prefetch?.trace || createTrace({ receivedAt });
  trace.event('request_received', {
    origin: prefetch ? 'autoplay-prefetch' : receivedAt === undefined ? 'autoplay' : 'command'
  });
  try {
    return await processPlayRequest(client, message, query, trace, { prefetch, autoplay });
  } catch (error) {
    trace.abort('unhandled-error');
    throw error;
  }
}

// A YouTube Music song in the shape of yt-dlp's metadata. The song is a video of its own, which
// the normal download pipeline plays by ID.
function songMetadata({ duration, ...music }) {
  return {
    provider: 'youtube-music',
    id: `${music.artist} - ${music.title}`,
    title: music.musicId,
    realTitle: music.title,
    url: `https://www.youtube.com/watch?v=${music.musicId}`,
    duration,
    thumbnail: music.artworkUrl,
    music
  };
}

async function processPlayRequest(client, message, query, trace, { prefetch, autoplay }) {
  const requestStartedAt = performance.now();
  // Links are often pasted without https://.
  const queryIsUrl = /^(https?:\/\/|www\.|((music|m)\.)?youtube\.com\/|youtu\.be\/)/i.test(query);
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
  const status = prefetch
    ? { show() {}, remove() {} }
    : createStatusMessage(message, trace);
  // The track is already queued here, so a failure must not fail the request: that would search
  // for and queue the same song a second time.
  function finishStatus(startedImmediately, track) {
    try {
      if (startedImmediately) status.remove();
      else status.show(`Added to queue · ${formatTrackLinks(track)}`);
    } catch (error) {
      console.warn('[Play] Could not describe the queued track:', error?.message);
    }
  }

  if (isSpotifyPlaylistUrl(query)) {
    finishPlayRequest({ outcome: 'delegated', source: 'spotify-playlist' });
    return handleSpotifyPlaylist(client, message, query);
  }

  let session = prefetch?.session;
  let targetGuildId = prefetch?.guildId;
  let targetChannelId;

  if (prefetch) endValidation();
  else {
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
    session = trace.measure('session_init', () =>
      ensureSession(targetGuildId, targetChannelId, guild.voiceAdapterCreator, trace)
    );
    session.lastChannel = message.channel;
    session.autoplayClient = client;
    session.autoplayMessage = message;
  }

  const enqueue = (track) => {
    if (autoplay) markAutoplayTrack(track, { ...autoplay, prefetched: Boolean(prefetch) });
    return prefetch
      ? prefetch.deliver(track)
      : queueTrackIntoSession(session, targetGuildId, track);
  };

  function useCachedTrack(cached, { meta = null, matchSource = 'exact' } = {}) {
    trace.setCacheHit(true);
    trace.setTrack(cached);
    if (!meta) trace.skip(['external_search', 'metadata'], 'cache-hit');
    trace.skip(['audio_ready', 'music_enrichment'], 'cache-hit');
    trace.skip('index_sync', 'cache-hit', { phase: 'new-track' });
    // Fills in what older records lack, only when yt-dlp already had to run for this request.
    const missing = {
      ...(!cached.duration && meta?.duration ? { duration: meta.duration } : {}),
      ...(cached.uploaderUrl ? {} : uploaderFields(meta))
    };
    if (Object.keys(missing).length) {
      Object.assign(cached, missing);
      try {
        trace.measure('library_persist', () => addTrackToCache(cached));
      } catch (error) {
        console.warn('[Library] Could not complete track metadata:', {
          trackId: cached.id,
          errorMessage: error?.message
        });
      }
    } else {
      trace.skip('library_persist', 'cache-hit');
    }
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
    // Otherwise the player looks for missing lyrics itself once the track starts.
    if (prefetch && session.lyricsEnabled) prepareLyrics(track, trace).keep(track);
    attachTrace(track, trace);
    const result = enqueue(track);
    recordCacheHit({ source: matchSource });
    finishPlayRequest({ outcome: 'success', source: 'cache' });
    finishStatus(result.startedImmediately, track);
    return matchSource;
  }

  trace.phase('library_search');
  // Chosen from the library, so looking it up again could only find something else.
  if (autoplay?.selection.libraryTrack) {
    trace.skip('lexical_search', 'cache-hit');
    useCachedTrack(autoplay.selection.libraryTrack, { matchSource: 'youtube-id' });
    return;
  }
  // YouTube URLs carry the stable cache key. Avoid yt-dlp entirely on an ID hit.
  const urlVideoId = queryIsUrl ? extractYouTubeVideoId(query) : null;
  if (urlVideoId) {
    const cachedById = trace.measure(
      'cache_lookup',
      () => getTrackFromCache({ id: urlVideoId }),
      (found) => ({ cache: found ? 'hit' : 'miss' }),
      { lookup: 'youtube-id' }
    );
    if (cachedById) {
      trace.skip('lexical_search', 'cache-hit');
      useCachedTrack(cachedById, { matchSource: 'youtube-id' });
      return;
    }
  }

  const linkType = queryIsUrl ? classifyYouTubeUrl(query) : null;
  if (linkType) {
    trace.skip('playlist_check', 'known-from-url', { playlist: linkType === 'playlist' });
    if (linkType === 'playlist') {
      finishPlayRequest({ outcome: 'delegated', source: 'youtube-playlist' });
      return handlePlaylist(client, message, query);
    }
  } else if (!prefetch && /youtube\.com|youtu\.be/.test(query)) {
    trace.phase('playlist_check');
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
  if (!queryIsUrl) {
    trace.phase('library_search');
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
      if (cacheSearch.track) {
        useCachedTrack(cacheSearch.track, { matchSource: cacheSearch.source });
        return;
      }
    } catch (error) {
      // An unavailable local search index must not break normal YouTube search.
      console.warn('[Lexical Search] Falling back to YouTube:', error.message);
    }
  } else {
    trace.skip('lexical_search', 'url-request');
  }

  trace.setCacheHit(false);
  status.show('Finding the track…');

  // Regular YouTube, for links and for songs YouTube Music does not offer. yt-dlp searches and
  // extracts metadata in one process, so the two cannot be timed separately.
  async function fetchFromYouTube(fallbackReason) {
    trace.phase('youtube_search');
    const t0 = performance.now();
    const link = /^https?:\/\//i.test(query) ? query : `https://${query}`;
    const input = queryIsUrl ? link : `ytsearch1:${query}`;
    if (queryIsUrl) trace.skip('external_search', 'url-request');
    else trace.event('external_search', { included_in: 'metadata', fallback: fallbackReason });
    const endMetadata = trace.start('metadata', { includes_search: !queryIsUrl });
    let metadataAttempts = 0;
    try {
      const result = await fetchMetadataWithFallback(input, {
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
            attempt: ++metadataAttempts,
            with_cookies: attempt.useCookies,
            error: attempt.classification
          });
        }
      });
      endMetadata({ attempts: metadataAttempts });
      const durationMs = performance.now() - t0;
      recordMetadataPipeline({
        success: true,
        durationMs,
        usedCookieFallback: result.usedCookieFallback
      });
      if (!queryIsUrl) {
        trace.setSearch({ provider: 'youtube', fallback: fallbackReason });
        recordSearch({ provider: 'youtube', reason: fallbackReason, durationMs });
      }
      return result.metadata;
    } catch (e) {
      endMetadata({
        status: 'failed',
        attempts: metadataAttempts,
        error: classifyMetadataError(e)
      });
      recordMetadataPipeline({
        success: false,
        durationMs: performance.now() - t0,
        usedCookieFallback: Boolean(e.usedCookieFallback),
        classification: classifyMetadataError(e)
      });
      finishPlayRequest({ outcome: 'failure', reason: 'metadata-failed' });
      console.error('[Metadata Error]', e);
      status.show('Couldn’t find this track. Try another title or link.');
      return null;
    }
  }

  async function findOnYouTubeMusic() {
    trace.phase('music_search');
    const startedAt = performance.now();
    const { track, reason, missing } = await musicResolver.search(query, { trace });
    if (!track) return { reason };
    trace.setSearch({ provider: 'youtube-music' });
    trace.skip('metadata', 'music-search');
    recordSearch({
      provider: 'youtube-music',
      durationMs: performance.now() - startedAt,
      missing
    });
    return { meta: songMetadata(track) };
  }

  if (urlVideoId) {
    // The link names the video, so one yt-dlp run can both describe and download it.
    const failure = await playFound(null, urlVideoId);
    if (!failure) return;
    if (failure.stopped || !failure.withoutMetadata) {
      finishPlayRequest({ outcome: 'failure', reason: 'download-failed' });
      status.show('Couldn’t play this track. Try another link.');
      return;
    }
  }

  const found = queryIsUrl ? {} : await findOnYouTubeMusic();
  const meta = found.meta || (await fetchFromYouTube(found.reason));
  if (!meta) return;
  const failure = await playFound(meta);
  if (!failure) return;
  // The song exists on YouTube Music but cannot be downloaded, for example in this region.
  if (meta.provider === 'youtube-music' && !failure.stopped) {
    const upload = await fetchFromYouTube('audio-unavailable');
    if (!upload || !(await playFound(upload))) return;
  }
  finishPlayRequest({ outcome: 'failure', reason: 'download-failed' });
  status.show('Couldn’t play this track. Try another link.');

  // Queues a video, which is described either by `found` or, for a video ID alone, by the download
  // itself. Returns the error when its audio could not be prepared.
  async function playFound(found, id = found.title) {
    // Known once the video is described: { meta, titleSan, videoTrack, musicMetadata, lyrics }.
    let video = null;
    if (found) {
      const titleSan = sanitizeTitle(found.id);
      trace.setTrack({ id, titleSan });
      const cached = trace.measure(
        'cache_lookup',
        () => getTrackFromCache({ id, titleSan }),
        (track) => ({ cache: track ? 'hit' : 'miss' }),
        { lookup: 'after-metadata' }
      );
      if (cached) {
        useCachedTrack(cached, { meta: found });
        return null;
      }
    } else {
      trace.setTrack({ id });
      trace.skip('external_search', 'url-request');
    }

    trace.phase('audio');
    const dlStart = performance.now();
    const generationAtStart = session.downloadGeneration || 0;
    const wasStopped = () => (session.downloadGeneration || 0) !== generationAtStart;
    const isObsolete = () => wasStopped() || Boolean(prefetch && !prefetch.isCurrent());
    const endAudioReady = trace.start('audio_ready');
    let downloadAttempts = 0;

    // Looks up everything else about the video while its audio downloads.
    function describe(meta) {
      status.show('Preparing the track…');
      const title = meta.id;
      const titleSan = sanitizeTitle(title);
      // A search result is already complete.
      if (meta.music) trace.skip('music_enrichment', 'music-search');
      // Nothing awaits it until then, so a failure must be handled here; the track plays without it.
      const musicMetadata =
        meta.music ||
        musicResolver.resolve({ id, duration: meta.duration || null }, { trace }).catch((error) => {
          console.warn('[YouTube Music] Lookup failed:', error?.message);
          return null;
        });
      // The library entry, apart from the file. Lyrics are searched for with the same metadata.
      const videoTrack = {
        id,
        title,
        videoTitle: meta.realTitle || title,
        titleSan,
        url: meta.url,
        duration: meta.duration || null,
        displayTitle: meta.realTitle || title,
        thumbnail: meta.thumbnail || null,
        ...uploaderFields(meta)
      };
      const lyrics =
        session.lyricsEnabled &&
        prepareLyrics(
          Promise.resolve(musicMetadata).then((music) =>
            applyMusicMetadata(normalizeTrack(videoTrack), music)
          ),
          trace
        );
      video = { meta, titleSan, videoTrack, musicMetadata, lyrics };
      return titleSan;
    }
    if (found) describe(found);

    try {
      const result = await downloadTrack({
        id,
        ...(video
          ? {
            url: video.meta.url,
            titleSan: video.titleSan,
            filenameTemplate: `${id}_${video.titleSan}.%(ext)s`
          }
          : {
            url: `https://www.youtube.com/watch?v=${id}`,
            onMetadata(meta) {
              trace.record('metadata', performance.now() - dlStart, {
                included_in: 'audio_ready'
              });
              return describe(meta);
            }
          }),
        trace,
        onRetry: ({ failedAttempt }) => {
          console.warn('[Download Retry]', failedAttempt);
          status.show('Taking a little longer. Trying again…');
        },
        onAttempt: (attempt) => {
          trace.countRequest();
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
            attempt: ++downloadAttempts,
            strategy: attempt.strategyKey,
            with_cookies: attempt.useCookies,
            auth: attempt.useCookies ? 'account' : 'anonymous',
            fallback: attempt.fallbackReason,
            format: attempt.format,
            required_wait_ms: attempt.requiredWaitMs,
            bytes: attempt.bytes,
            error: attempt.classification
          });
        }
      });
      endAudioReady({ attempts: downloadAttempts });

      recordDownloadPipeline({
        success: true,
        durationMs: performance.now() - dlStart,
        attemptCount: result.attemptHistory.length,
        usedCookieFallback: result.attemptHistory.slice(1).some((attempt) => attempt.useCookies)
      });

      if (wasStopped()) {
        finishPlayRequest({ outcome: 'cancelled', reason: 'session-stopped-during-download' });
        status.remove();
        return null;
      }

      const { meta, videoTrack, musicMetadata, lyrics } = video;
      trace.phase('music_metadata');
      const libraryTrack = applyMusicMetadata(
        normalizeTrack({ ...videoTrack, filePath: result.filePath }),
        await musicMetadata
      );
      trace.phase('library_write');
      trace.measure('library_persist', () => addTrackToCache(libraryTrack));
      try {
        await trace.measure('index_sync', () => indexCachedTrack(libraryTrack), null, {
          phase: 'new-track'
        });
      } catch (error) {
        console.warn(
          '[Lexical Search] New track will be retried by index synchronization:',
          error.message
        );
      }

      scheduleEmbedding(libraryTrack);

      const track = {
        ...libraryTrack,
        source: 'download',
        artist: libraryTrack.artist,
        uploader: meta.uploader || null,
        album: libraryTrack.album,
        requester
      };
      if (lyrics) lyrics.keep(track);

      if (isObsolete()) {
        const reason = wasStopped() ? 'session-stopped-during-metadata' : 'prefetch-obsolete';
        finishPlayRequest({ outcome: 'cancelled', reason });
        status.remove();
        return null;
      }

      attachTrace(track, trace);
      const queueResult = enqueue(track);
      finishPlayRequest({ outcome: 'success', source: 'download' });

      finishStatus(queueResult.startedImmediately, track);
      return null;
    } catch (e) {
      // Has no effect when the download succeeded and a later step failed.
      endAudioReady({
        status: 'failed',
        attempts: downloadAttempts,
        error: e.classification || 'unknown'
      });
      // The video is looked up separately next, and that download is the one that counts.
      if (e.withoutMetadata && !e.providerLimit && !isObsolete()) return { withoutMetadata: true };
      recordDownloadPipeline({
        success: false,
        durationMs: performance.now() - dlStart,
        attemptCount: e.attemptHistory?.length || e.attempts?.length || 0,
        usedCookieFallback: Boolean(e.attemptHistory?.slice(1).some((attempt) => attempt.useCookies)),
        classification: e.classification || 'unknown'
      });
      console.error(`❌ [Download Error] yt-dlp exited with code ${e.code}`);
      console.error('----- STDERR -----');
      console.error((e.stderrData || '').trim());
      console.error('----- STDOUT -----');
      console.error((e.stdoutData || '').trim());
      console.error('------------------');

      // Searching for another upload would only add requests while YouTube limits them.
      return { stopped: isObsolete() || Boolean(e.providerLimit) };
    } finally {
      // Keeps nothing for a track that never reached the library.
      if (video?.lyrics) video.lyrics.discard();
    }
  }
}

module.exports = {
  handlePlayRequest
};
