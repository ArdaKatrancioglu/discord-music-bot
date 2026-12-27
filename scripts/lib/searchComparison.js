// Measures song selection for text queries built from the annotated library. The offline mode
// replaces YouTube Music with the library's own songs, ranked by similarity: it shows whether the
// right result is recognized and wrong ones are refused, not how good YouTube's ranking is.
const { fuzzyScorers, normalizeText, scoreTrack, tokenize } = require('../../src/core/searchText');
const {
  alteredKinds,
  baseTitle,
  createArtistDirectory,
  parseTrackIdentity,
  sameArtist,
  splitNames
} = require('../../src/core/trackIdentity');
const { selectSong } = require('../../src/core/musicSearch');
const { records, toTrack } = require('./lyricsRegression');

const RESULTS = 20;

// Judges results independently of the rules that selected them.
const compact = (value) => normalizeText(value).replace(/ /g, '');
const recordingKinds = (title) => alteredKinds(title).sort();

function sameRecording(result, identity, { anyVersion = false } = {}) {
  const title = (value) => compact(baseTitle(value).replace(/\s*\([^)]*\)/g, ''));
  const names = splitNames(result.artist || '', { joint: true });
  return (
    title(result.title) === title(identity.title) &&
    splitNames(identity.artist, { joint: true }).some((name) =>
      names.some((other) => sameArtist(name, other))
    ) &&
    (anyVersion || recordingKinds(result.title).join() === recordingKinds(identity.title).join())
  );
}

function songsAndQueries() {
  const tracks = records.map(toTrack);
  const directory = createArtistDirectory(tracks.flatMap((track) => track.artists || []));
  const songs = new Map();
  for (const track of tracks)
    // A music_id with an album is a song in the catalogue; the rest are videos.
    if (track.musicId && track.album && !songs.has(track.musicId))
      songs.set(track.musicId, {
        musicId: track.musicId,
        title: track.title,
        artist: track.artist,
        artists: track.artists,
        album: track.album,
        duration: track.duration
      });
  const items = records
    .filter((record) => record.annotation.strict)
    .map((record) => {
      const track = toTrack(record);
      return { record, track, identity: parseTrackIdentity(track, directory) };
    });
  return { songs: [...songs.values()], items, directory };
}

const QUERIES = {
  'artist title': ({ identity }) => `${identity.artist} ${identity.title}`,
  'title - artist': ({ identity }) => `${identity.title} - ${identity.artist}`,
  'title only': ({ identity }) => identity.title,
  'video title': ({ record }) => record.videoTitle,
  'lower case, no accents': ({ identity }) => normalizeText(`${identity.artist} ${identity.title}`),
  'one typo': ({ identity }) => {
    const words = `${identity.artist} ${identity.title}`.split(' ');
    const longest = words.reduce((a, b) => (b.length > a.length ? b : a));
    if (longest.length < 6) return null;
    const typo = longest.slice(0, 3) + longest[4] + longest[3] + longest.slice(5);
    return words.map((word) => (word === longest ? typo : word)).join(' ');
  }
};
// Versions the catalogue does not have, so nothing may be selected.
const OTHER_VERSIONS = ['remix', 'live', 'nightcore', 'slowed reverb', 'cover', 'akustik'];

async function compareOffline() {
  const { songs, items } = songsAndQueries();
  const { tokenRatio } = await fuzzyScorers();
  const fields = songs.map((song) => ({
    title: normalizeText(song.title),
    artist: normalizeText(song.artist)
  }));
  const provider = (query, without) => {
    const tokens = [...new Set(tokenize(query))];
    return songs
      .map((song, index) => ({
        song,
        score: without?.(song)
          ? -1
          : scoreTrack(tokens, fields[index], new Map(), 1, tokenRatio).score
      }))
      .filter(({ score }) => score > 0.2)
      .sort((a, b) => b.score - a.score)
      .slice(0, RESULTS)
      .map(({ song }) => song);
  };
  const available = items.filter(({ track }) => track.musicId && track.album);
  const report = {};
  const mistakes = [];
  const measure = async (name, list, makeQuery, without) => {
    const row = { queries: 0, correct: 0, fallback: 0, wrong: 0 };
    for (const item of list) {
      const query = makeQuery(item);
      if (!query) continue;
      row.queries++;
      const { track, reason } = await selectSong(query, provider(query, without?.(item)));
      if (!track) row.fallback++;
      else if (!without && sameRecording(track, item.identity)) row.correct++;
      else {
        row.wrong++;
        mistakes.push({ name, query, selected: `${track.artist} | ${track.title}`, reason });
      }
    }
    report[name] = row;
  };
  for (const [name, makeQuery] of Object.entries(QUERIES))
    await measure(name, available, makeQuery);
  // The song itself is missing from the catalogue: anything selected is an unrelated song.
  const missing =
    ({ identity }) =>
      (song) =>
        sameRecording(song, identity, { anyVersion: true });
  await measure('song not offered', available, QUERIES['artist title'], missing);
  const plain = available.filter(({ identity }) => !recordingKinds(identity.title).length);
  for (const [index, version] of OTHER_VERSIONS.entries())
    await measure(
      `version not offered: ${version}`,
      plain.filter((_, position) => position % OTHER_VERSIONS.length === index),
      ({ identity }) => `${identity.artist} ${identity.title} ${version}`,
      () => () => false
    );
  return { songs: songs.length, report, mistakes };
}

module.exports = { compareOffline, sameRecording, songsAndQueries };
