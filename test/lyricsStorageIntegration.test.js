const test = require('node:test');
const assert = require('node:assert/strict');
const {
  addTrackToCache,
  getTrackFromCache,
  getTrackLyrics,
  updateTrackLyrics
} = require('../src/core/musicIndex');
const { getDatabase } = require('../src/database/store');
const {
  fetchSyncedLyrics,
  selectBestResult,
  parseTrackIdentity
} = require('../src/services/lyricsService');

test('lyrics are read from SQLite and refetched with clean metadata when missing or corrupt', async () => {
  const originalFetch = global.fetch;
  let requests = 0;
  const track = {
    id: 'lyricstest1',
    title: 'Clean title - Remix',
    artist: 'Actual artist',
    album: 'Album',
    duration: 20,
    videoTitle: 'Uploader Official Video',
    filePath: '/audio/unchanged.webm',
    titleSan: 'old_file'
  };
  addTrackToCache(track);
  global.fetch = async (url) => {
    requests++;
    assert.equal(url.searchParams.get('track_name'), track.title);
    assert.equal(url.searchParams.get('artist_name'), track.artist);
    assert.equal(url.searchParams.get('album_name'), track.album);
    return {
      ok: true,
      status: 200,
      json: async () => [
        {
          id: 4711,
          trackName: track.title,
          artistName: track.artist,
          duration: 20,
          syncedLyrics: '[00:01.2345]İ & 世界\n[00:03]second'
        }
      ]
    };
  };
  try {
    assert.equal((await fetchSyncedLyrics(track))[0].timestamp, 1.2345);
    assert.equal(getTrackLyrics(track).lines[0].text, 'İ & 世界');
    const row = getDatabase().prepare('SELECT * FROM track_lyrics').get();
    assert.deepEqual([row.source, row.source_id, row.status], ['lrclib', '4711', 'synced']);
    await fetchSyncedLyrics(track);
    assert.equal(requests, 1);
    getDatabase().exec('UPDATE track_lyrics SET ttml = \'broken\'');
    assert.equal(getTrackLyrics(track), null);
    await fetchSyncedLyrics(track);
    assert.equal(requests, 2);
    assert.equal(updateTrackLyrics(track.id, null), true);
    await fetchSyncedLyrics(track);
    assert.equal(requests, 3);
    assert.equal(getTrackFromCache({ id: track.id }).filePath, track.filePath);
  } finally {
    global.fetch = originalFetch;
  }
});

test('plain-only LRCLIB results persist as untimed TTML', async () => {
  const originalFetch = global.fetch;
  const track = {
    id: 'plainlyric1',
    title: 'Plain title',
    artist: 'Artist',
    videoTitle: 'Video',
    duration: 20
  };
  addTrackToCache(track);
  global.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => [
      {
        trackName: track.title,
        artistName: track.artist,
        duration: 20,
        plainLyrics: 'Plain lyrics 世界'
      }
    ]
  });
  try {
    assert.equal(await fetchSyncedLyrics(track), null);
    assert.equal(getTrackLyrics(track).plainLyrics, 'Plain lyrics 世界');
  } finally {
    global.fetch = originalFetch;
  }
});

test('lyrics rejects incompatible durations and artists and preserves verified titles containing dashes', () => {
  const identity = { title: 'Song', artist: 'Artist', duration: 200 };
  const candidate = {
    trackName: 'Song',
    artistName: 'Artist',
    duration: 120,
    syncedLyrics: '[00:01]line'
  };
  assert.equal(selectBestResult([candidate], identity), null);
  assert.equal(
    selectBestResult([{ ...candidate, duration: 200, artistName: 'Someone else' }], identity),
    null
  );
  assert.equal(
    selectBestResult(
      [{ ...candidate, duration: 200, syncedLyrics: '[04:00]impossible' }],
      identity
    ),
    null
  );
  assert.equal(
    parseTrackIdentity({ title: 'Song - Remix', artist: 'Artist', videoTitle: 'Video' }).title,
    'Song - Remix'
  );
  assert.equal(
    parseTrackIdentity({ title: 'Video without artist', uploader: 'Channel' }).artist,
    ''
  );
});
