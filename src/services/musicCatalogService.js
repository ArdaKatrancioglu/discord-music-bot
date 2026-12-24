const { indexPath } = require('../core/musicIndex');
const { libraryDataFile } = require('../core/libraryPaths');
const { YouTubeMusicResolver } = require('../core/youtubeMusicMetadata');
const { tokenize, fuzzyScorers, scoreTrack } = require('../core/searchText');

// One resolver, so searches and enrichment share its client, cache and rate limit.
const musicResolver = new YouTubeMusicResolver({
  cachePath: libraryDataFile(indexPath, 'youtube-music-cache.json')
});

// Words people add to a search that are not part of a song's catalog title.
const SEARCH_NOISE = new Set(
  'official video audio music lyrics lyric visualizer mv hd hq 4k song by ft feat'.split(' ')
);
// A version the user did not ask for must not replace the original recording.
const VERSION_WORDS = new Set(
  (
    'live remix cover karaoke instrumental acoustic acapella nightcore slowed sped reverb demo ' +
    'tribute orchestral piano 8d'
  ).split(' ')
);

function matchesQuery(queryTokens, { title, artist }, ratio) {
  const titleTokens = tokenize(title);
  if (titleTokens.some((token) => VERSION_WORDS.has(token) && !queryTokens.includes(token))) {
    return false;
  }
  const score = (tokens) => scoreTrack(tokens, { title, artist }, new Map(), 0, ratio);
  let result = score(queryTokens);
  const meaningful = queryTokens.filter(
    (token) => !(SEARCH_NOISE.has(token) && result.unmatchedTokens.includes(token))
  );
  if (!meaningful.length) return false;
  if (meaningful.length < queryTokens.length) result = score(meaningful);
  // The same bar local library matches have to clear.
  return result.quality >= 0.8 && result.coverage >= 0.85;
}

// Returns the best catalog song for a text query, or null when YouTube search should decide.
async function findCatalogSong(query, { isExcluded = () => false, trace } = {}) {
  const queryTokens = [...new Set(tokenize(query))];
  if (!queryTokens.length || queryTokens.length > 32) return null;
  const [{ tokenRatio }, songs] = await Promise.all([
    fuzzyScorers(),
    musicResolver.search(query, { trace })
  ]);
  return (
    songs.find(
      (song) =>
        !isExcluded(song.metadata.musicId) && matchesQuery(queryTokens, song.metadata, tokenRatio)
    ) || null
  );
}

module.exports = { findCatalogSong, matchesQuery, musicResolver };
