const { addTrackToCache, updateTrackMetadata } = require('../core/musicIndex');
const { applyMusicMetadata } = require('../core/youtubeMusicMetadata');
const { indexCachedTrack } = require('./cacheSearchService');
const { musicResolver } = require('./musicCatalogService');
const { NOOP_TRACE } = require('./perfService');

const METADATA_FIELDS = [
  'title',
  'artist',
  'artists',
  'album',
  'year',
  'artworkUrl',
  'musicId',
  'metadataSource'
];

// Work left after a downloaded track can already play, one job per track id.
const jobs = new Map();

async function updateSearchIndex(track, trace, phase) {
  try {
    await trace.measure('index_sync', () => indexCachedTrack(track), null, { phase });
  } catch (error) {
    console.warn(
      '[Lexical Search] New track will be retried by index synchronization:',
      error.message
    );
  }
}

async function runJob(libraryTrack, song, trace, identityReady) {
  // Let playback start first. A crash before this point loses nothing: the library picks up
  // unindexed media files on startup.
  await new Promise((resolve) => setImmediate(resolve));
  let stored = libraryTrack;
  try {
    stored = trace.measure('library_persist', () => addTrackToCache(libraryTrack));
  } catch (error) {
    console.warn('[Library] Could not save the new track:', error.message);
  }
  await updateSearchIndex(stored, trace, 'new-track');
  // A catalog song already has its verified title and artist; only extras are missing.
  if (song) identityReady();

  const metadata = song
    ? await musicResolver.completeSong(song, { trace })
    : await musicResolver.resolve(libraryTrack, { trace });
  if (!metadata) return null;
  const overwrite = Boolean(song);
  try {
    const updated = trace.measure('metadata_persist', () =>
      updateTrackMetadata(libraryTrack.id, metadata, { overwrite })
    );
    if (updated) {
      await updateSearchIndex(updated, trace, 'enriched-track');
      return updated;
    }
  } catch (error) {
    console.warn('[Library] Could not save track metadata:', error.message);
  }
  return applyMusicMetadata(libraryTrack, metadata, { overwrite });
}

// Saves, indexes and enriches a new track in the background.
function startTrackCompletion(libraryTrack, { song = null, trace = NOOP_TRACE } = {}) {
  if (jobs.has(libraryTrack.id)) return;
  let identityReady;
  const identity = new Promise((resolve) => (identityReady = resolve));
  const done = runJob(libraryTrack, song, trace.background(), identityReady)
    .catch((error) => {
      console.warn('[Library] Track completion failed:', error.message);
      return null;
    })
    .finally(() => {
      identityReady();
      jobs.delete(libraryTrack.id);
    });
  jobs.set(libraryTrack.id, { identity, done });
}

// Copies enriched metadata onto a queued or playing track once it is known.
function followTrackCompletion(track, onUpdate) {
  jobs.get(track.id)?.done.then((updated) => {
    if (!updated) return;
    for (const field of METADATA_FIELDS) {
      if (updated[field] !== undefined) track[field] = updated[field];
    }
    onUpdate?.(track);
  });
}

// Lyrics must be matched and saved with the verified title and artist. Null when known already.
function pendingTrackIdentity(id) {
  return jobs.get(id)?.identity || null;
}

module.exports = { followTrackCompletion, pendingTrackIdentity, startTrackCompletion };
