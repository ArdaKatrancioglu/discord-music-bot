const fs = require('fs');
const path = require('path');
const { parseCachedMp3Filename } = require('../utils/titleUtils');
const { getDatabase } = require('../database/store');
const { TrackRepository } = require('../database/trackRepository');
const { LyricsRepository } = require('../database/lyricsRepository');
const { createArtistDirectory } = require('./trackIdentity');
const {
  databasePath,
  resolveIndexPath,
  libraryMusicDirectory,
  MEDIA_FILE_PATTERN
} = require('./libraryPaths');

// The legacy index location still identifies the library directory.
const indexPath = resolveIndexPath();
if (
  !process.env.MUSIC_INDEX_PATH &&
  !fs.existsSync(indexPath) &&
  !fs.existsSync(databasePath(indexPath)) &&
  fs.existsSync(path.resolve('downloadedMusic/index.json'))
) {
  throw new Error(
    'Legacy downloadedMusic library detected. Rename it to data and run npm run migrate:layout before starting the bot.'
  );
}
const musicDir = libraryMusicDirectory(indexPath);
const root = path.dirname(indexPath);
if (fs.existsSync(root) && fs.readdirSync(root).some((file) => MEDIA_FILE_PATTERN.test(file))) {
  throw new Error(
    'Legacy flat media layout detected. Stop the bot and run npm run migrate:layout first.'
  );
}

const database = getDatabase();
const tracks = new TrackRepository(database);
const lyricsDocuments = new LyricsRepository(database);
const dataVersion = database.prepare('PRAGMA data_version');

// Search and shuffle need the whole library, so keep the last read, by internal key.
// data_version only reports commits from other connections; own writes refresh their record.
let snapshot = null;
let snapshotVersion;
let artistDirectory = null;
function allTracks() {
  const version = dataVersion.get().data_version;
  if (!snapshot || version !== snapshotVersion) {
    snapshot = new Map(tracks.entries().map(({ key, track }) => [key, track]));
    snapshotVersion = version;
    artistDirectory = null;
  }
  return [...snapshot.values()];
}

function refreshSnapshot(key) {
  const track = tracks.findByKey(key);
  snapshot?.set(key, track);
  artistDirectory = null;
  return track;
}

function addUntrackedMedia() {
  const found = [];
  for (const file of fs.readdirSync(musicDir)) {
    if (!MEDIA_FILE_PATTERN.test(file)) continue;
    const filePath = path.join(musicDir, file);
    const { id, titleSan, title } = parseCachedMp3Filename(file);
    const track = {
      id,
      title,
      videoTitle: title,
      titleSan,
      filePath,
      url: id ? `https://www.youtube.com/watch?v=${id}` : null
    };
    const alreadyFound = found.some((other) =>
      id ? other.id === id : !other.id && other.titleSan === titleSan
    );
    if (!alreadyFound && !tracks.has(track)) found.push(track);
  }
  if (found.length) tracks.insertMany(found);
}

fs.mkdirSync(musicDir, { recursive: true });
addUntrackedMedia();

function getTrackFromCache({ id, titleSan }) {
  if (id) {
    const track = tracks.findByVideoId(id);
    if (track) return track;
    // Old filename parsing stored some malformed IDs; the filename still has the real one.
    const misidentified = allTracks().find(
      (item) =>
        !/^[A-Za-z0-9_-]{11}$/.test(item.id || '') &&
        item.filePath &&
        parseCachedMp3Filename(path.basename(item.filePath)).id === id
    );
    return misidentified ? { ...misidentified } : null;
  }
  return titleSan ? tracks.findByTitle(titleSan) : null;
}

function addTrackToCache(track) {
  return { ...refreshSnapshot(tracks.save(track)) };
}

// The internal key other tables use for a track, or null when it is not in the library.
function getTrackKey(track) {
  return tracks.findKey(track);
}

function getTrackByKey(key) {
  return tracks.findByKey(key);
}

// The library's own artist names, which show which half of an unknown video title is the artist.
function getArtistDirectory() {
  const library = allTracks();
  artistDirectory ||= createArtistDirectory(library.flatMap((track) => track.artists || []));
  return artistDirectory;
}

// Parsed lyrics of a library track, or null when there are none or they cannot be read.
function getTrackLyrics(track) {
  try {
    const key = track ? tracks.findKey(track) : null;
    return key === null ? null : lyricsDocuments.read(key);
  } catch (error) {
    console.warn('[Lyrics Cache] Could not read lyrics:', error.message);
    return null;
  }
}

// Stores fetched lyrics, or removes the stored ones when lyrics is null.
function updateTrackLyrics(trackId, lyrics) {
  if (!trackId) return false;
  try {
    const track = tracks.findByVideoId(trackId);
    if (!track) return false;
    const key = tracks.findKey(track);
    if (lyrics) return lyricsDocuments.save(key, lyrics, track);
    lyricsDocuments.remove(key);
    return true;
  } catch (error) {
    console.warn('[Lyrics Cache] Could not persist lyrics:', error.message);
    return false;
  }
}

function updateTrackLyricsOffset(trackId, lyricsOffset, titleSan) {
  try {
    const key = tracks.setLyricsOffset({ id: trackId, titleSan }, Number(lyricsOffset) || 0);
    if (key === null) return false;
    refreshSnapshot(key);
    return true;
  } catch (error) {
    console.warn('[Lyrics Offset] Could not persist offset:', error.message);
    return false;
  }
}

function listAllCachedTracksUnique() {
  return allTracks().map((track) => ({ ...track }));
}

console.log(`[Init] Library: ${tracks.count()} track(s)`);
module.exports = {
  indexPath,
  musicDir,
  getArtistDirectory,
  getTrackByKey,
  getTrackFromCache,
  getTrackKey,
  getTrackLyrics,
  addTrackToCache,
  updateTrackLyrics,
  updateTrackLyricsOffset,
  listAllCachedTracksUnique
};
