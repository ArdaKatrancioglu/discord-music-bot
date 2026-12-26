const { MusicSearchIndex } = require('../core/musicSearchIndex');
const { tokenize } = require('../core/searchText');
const { getDatabase } = require('../database/store');
const { LyricsRepository } = require('../database/lyricsRepository');

let index;
function getIndex() {
  index ||= new MusicSearchIndex({ lyrics: new LyricsRepository(getDatabase()) });
  return index;
}

async function searchCachedMusic(query, tracks, trace) {
  const result = await getIndex().search(query, tracks, { trace });
  const exact = result.candidates[0]?.exactPhrase ? 'keyword' : 'lexical';
  return {
    track: result.match,
    source: result.match ? result.matchedBy || exact : null,
    score: result.bestScore
  };
}

async function initializeCachedSearch(tracks) {
  const result = getIndex().synchronize(tracks);
  return { ...result, lyrics: getIndex().synchronizeLyrics() };
}

async function indexCachedTrack(track) {
  return getIndex().upsert(track);
}

function closeCachedSearch() {
  index?.close();
  index = null;
}

module.exports = {
  comparableWords: tokenize,
  searchCachedMusic,
  initializeCachedSearch,
  indexCachedTrack,
  closeCachedSearch
};
