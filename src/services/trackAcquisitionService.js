// Finds a track in the library, or acquires it with the pipeline playback uses and adds it there.
// All acquisitions of the download feature go through one scheduler.
const fsp = require('fs').promises;
const { config } = require('../core/downloadConfig');
const {
  getTrackFromCache,
  addTrackToCache,
  listAllCachedTracksUnique
} = require('../core/musicIndex');
const {
  classifyMetadataError,
  extractYouTubeVideoId,
  fetchMetadataWithFallback
} = require('../core/youtubeMetadata');
const { getPlaylistTracks } = require('../core/playlist_scraper');
const { uploaderFields } = require('../core/profileLinks');
const { normalizeTrack } = require('../core/trackModel');
const { applyMusicMetadata } = require('../core/youtubeMusicMetadata');
const { sanitizeTitle } = require('../utils/titleUtils');
const { AcquisitionScheduler } = require('./acquisitionScheduler');
const { searchCachedMusic, indexCachedTrack } = require('./cacheSearchService');
const {
  downloadTrack,
  foregroundDownloadCount,
  onForegroundDownloadEnd,
  parseRetryAfter
} = require('./downloadService');
const { scheduleEmbedding } = require('./embeddingService');
const { getMusicResolver } = require('./musicResolverService');

// A failure with a stable analytics classification and a short, user-safe Discord message.
class DownloadError extends Error {
  constructor(reason, userMessage) {
    super(userMessage);
    this.name = 'DownloadError';
    this.reason = reason;
  }
}

const FAILURES = {
  'track-not-found': 'Couldn’t find that track. Try a different name or link.',
  'source-unavailable': 'That source is not available for downloads.',
  'audio-unavailable': 'The audio for this track isn’t available.',
  'provider-limited': 'The source is limiting requests right now. Please try again later.',
  'storage-full': 'The server is temporarily out of download space. Please try again later.',
  'temporary-failure': 'Something went wrong. Please try again later.'
};
const failure = (reason) => new DownloadError(reason, FAILURES[reason]);

const errorText = (error) => `${error?.message || ''}\n${error?.stderrData || ''}`;
const classificationOf = (error) => error?.classification || classifyMetadataError(error);
const isProviderLimit = (error) =>
  Boolean(error?.providerLimit) ||
  classificationOf(error) === 'rate-limited' ||
  /not a bot/i.test(errorText(error));

// What the scheduler does after a failure. Every strategy of the pipeline was already tried, so
// only what may pass by itself is worth another run; a refusal is final.
function classifyForRetry(error) {
  if (error instanceof DownloadError) return { kind: 'permanent' };
  if (isProviderLimit(error)) {
    const retryAfterMs = error.retryAfterMs || parseRetryAfter(errorText(error));
    return { kind: 'rate-limited', retryAfterMs };
  }
  const passing =
    classificationOf(error) === 'network' || /http error 5\d\d/i.test(errorText(error));
  return { kind: passing ? 'transient' : 'permanent' };
}

function toDownloadError(error) {
  if (error instanceof DownloadError || error?.cancelled) return error;
  if (isProviderLimit(error)) return failure('provider-limited');
  const classification = classificationOf(error);
  if (classification === 'no-results') return failure('track-not-found');
  if (classification === 'storage') return failure('storage-full');
  if (classification === 'format-unavailable') return failure('audio-unavailable');
  if (
    classification === 'restricted' ||
    classification === 'access-denied' ||
    /video unavailable|not available|does not exist|removed by/i.test(errorText(error))
  )
    return failure('source-unavailable');
  return failure('temporary-failure');
}

const scheduler = new AcquisitionScheduler({
  concurrency: config.acquisitionConcurrency,
  minIntervalMs: config.acquisitionIntervalMs,
  maxRetries: config.acquisitionMaxRetries,
  maxPauseMs: config.acquisitionMaxPauseMs,
  classify: classifyForRetry,
  foregroundCount: foregroundDownloadCount
});
onForegroundDownloadEnd(() => scheduler.pump());

// Size of a usable audio file, or 0.
async function audioFileSize(filePath) {
  if (!filePath) return 0;
  const stats = await fsp.lstat(filePath).catch(() => null);
  return stats?.isFile() ? stats.size : 0;
}

// The library's track with this video ID, when its audio file still exists.
async function findLocalById(id) {
  const track = getTrackFromCache({ id });
  return track && (await audioFileSize(track.filePath)) ? track : null;
}

// The same library search as playback. A failing index must not prevent the online search.
async function findLocalByName(query, trace) {
  try {
    const { track } = await searchCachedMusic(query, listAllCachedTracksUnique(), trace);
    return track && (await audioFileSize(track.filePath)) ? track : null;
  } catch (error) {
    console.warn('[Download] Library search failed:', error.message);
    return null;
  }
}

// A YouTube Music song: { id, title, url, duration, thumbnail, music }, or null.
async function searchMusic(query, trace) {
  const { track } = await getMusicResolver().search(query, { trace });
  if (!track) return null;
  const { duration = null, ...music } = track;
  return {
    id: music.musicId,
    title: music.title,
    url: `https://www.youtube.com/watch?v=${music.musicId}`,
    duration,
    thumbnail: music.artworkUrl || null,
    music
  };
}

function describe(metadata) {
  return {
    id: metadata.realId,
    title: metadata.realTitle || metadata.id,
    url: metadata.url,
    duration: metadata.duration || null,
    thumbnail: metadata.thumbnail || null,
    ...uploaderFields(metadata)
  };
}

async function lookUp(input, trace) {
  const { metadata } = await fetchMetadataWithFallback(input, { trace, stopAtProviderLimit: true });
  return describe(metadata);
}

const fileTitle = (video) => sanitizeTitle(video.title || '') || video.id;

// Runs inside the scheduler. Resolves to { track, source }.
async function acquire(id, known, trace) {
  // Playback or another request may have added it while this one waited.
  const existing = await findLocalById(id);
  if (existing) return { track: existing, source: 'local' };

  let video = known;
  const download = () =>
    downloadTrack({
      id,
      background: true,
      trace,
      ...(video
        ? {
          url: video.url,
          titleSan: fileTitle(video),
          filenameTemplate: `${id}_${fileTitle(video)}.%(ext)s`
        }
        : {
          // One yt-dlp run both describes and downloads the video.
          url: `https://www.youtube.com/watch?v=${id}`,
          onMetadata(metadata) {
            video = describe(metadata);
            return fileTitle(video);
          }
        })
    });
  let result;
  try {
    result = await download();
  } catch (error) {
    if (!error?.withoutMetadata || isProviderLimit(error)) throw error;
    const added = await findLocalById(id);
    if (added) return { track: added, source: 'local' };
    video = await lookUp(`https://www.youtube.com/watch?v=${id}`, trace);
    if (video.id !== id) throw failure('source-unavailable');
    result = await download();
  }
  if (!(await audioFileSize(result.filePath))) throw failure('audio-unavailable');

  // A record whose file had disappeared keeps its corrected metadata.
  const record = getTrackFromCache({ id });
  let track;
  if (record) track = { ...record, filePath: result.filePath };
  else {
    const music =
      video.music ||
      (await getMusicResolver()
        .resolve({ id, duration: video.duration }, { trace })
        .catch((error) => {
          console.warn('[Download] YouTube Music lookup failed:', error?.message);
          return null;
        }));
    const details = { ...video };
    delete details.music;
    track = applyMusicMetadata(
      normalizeTrack({
        ...details,
        videoTitle: video.title,
        displayTitle: video.title,
        titleSan: fileTitle(video),
        filePath: result.filePath
      }),
      music
    );
  }
  const saved = addTrackToCache(track);
  try {
    await indexCachedTrack(saved);
  } catch (error) {
    console.warn('[Download] Search index sync deferred:', error.message);
  }
  scheduleEmbedding(saved);
  return { track: saved, source: 'acquired' };
}

// `options` are the scheduler's: { group, signal, onStart, onSettled }.
async function acquireTrack(id, { known = null, trace, ...options }) {
  const local = await findLocalById(id);
  if (local) return { track: local, source: 'local' };
  try {
    return (await scheduler.run(id, () => acquire(id, known, trace), options)).value;
  } catch (error) {
    throw toDownloadError(error);
  }
}

// The first regular YouTube result: a description acquireTrack() accepts as `known`.
async function searchYouTube(query, { trace, ...options }) {
  try {
    const { value } = await scheduler.run(
      `search:${query}`,
      () => lookUp(`ytsearch1:${query}`, trace),
      options
    );
    if (!extractYouTubeVideoId(`https://youtu.be/${value.id}`)) throw failure('track-not-found');
    return value;
  } catch (error) {
    throw toDownloadError(error);
  }
}

// { title, entries: [{ id, title }] } in playlist order, at most `limit` entries.
async function listPlaylist(url, { limit, ...options }) {
  try {
    const { value } = await scheduler.run(
      `playlist:${url}`,
      () => getPlaylistTracks(url, { limit }),
      options
    );
    return { title: value[0]?.playlistTitle || null, entries: value };
  } catch (error) {
    throw toDownloadError(error);
  }
}

module.exports = {
  DownloadError,
  acquireTrack,
  audioFileSize,
  classifyForRetry,
  failure,
  findLocalById,
  findLocalByName,
  listPlaylist,
  scheduler,
  searchMusic,
  searchYouTube
};
