const test = require('node:test');
const assert = require('node:assert/strict');
const { MusicSearchIndex } = require('../src/core/musicSearchIndex');
const { openDatabase } = require('../src/database/database');
const { TrackRepository } = require('../src/database/trackRepository');
const { LyricsRepository } = require('../src/database/lyricsRepository');

const songs = [
  { id: 'unlyrical01', title: 'No words', artist: 'Quiet Band', lyrics: null },
  {
    id: 'silence0001',
    title: 'The Sound of Silence',
    artist: 'Disturbed',
    lyrics:
      '[00:01.250]Hello darkness, my old friend\n[00:05.5]I\'ve come to talk with you again\n[00:09]Because a vision softly creeping'
  },
  {
    id: 'turkish0001',
    title: 'İşte Öyle Bir Şey',
    artist: 'Erol Evgin',
    lyrics: '[00:01]Sanki ışıklar sönmüş bütün şehirde\n[00:04]Bir garip çocuk ağlıyor içimde'
  },
  {
    id: 'chinese0001',
    title: '月亮',
    artist: '邓丽君',
    lyrics: '[00:01]你问我爱你有多深\n[00:05]月亮代表我的心'
  },
  { id: 'arctic00001', title: 'Do I Wanna Know?', artist: 'Arctic Monkeys', lyrics: null },
  {
    id: 'quoting0001',
    title: 'Medley',
    artist: 'Someone',
    lyrics: '[00:01]do i wanna know arctic monkeys\n[00:03]maybe tomorrow we will dance together'
  }
];

function fixture(t) {
  const db = openDatabase(':memory:');
  const repository = new TrackRepository(db);
  const lyrics = new LyricsRepository(db);
  // Internal IDs that differ from the ones the search index will assign.
  repository.save({ id: 'removed0001', title: 'Removed' });
  db.exec('DELETE FROM tracks');
  for (const { lyrics: syncedLyrics, ...track } of songs) {
    repository.save(track);
    if (syncedLyrics) lyrics.save(repository.findKey(track), { syncedLyrics }, track);
  }
  const index = new MusicSearchIndex({ storePath: ':memory:', lyrics });
  t.after(() => {
    index.close();
    db.close();
  });
  const find = async (query) => {
    const result = await index.search(query, repository.list());
    return result.match && [result.match.id, result.matchedBy || 'title'];
  };
  return { db, repository, lyrics, index, find };
}

test('songs are found by exact, approximate and multilingual lyrics fragments', async (t) => {
  const { find } = fixture(t);
  for (const [query, id] of [
    ['hello darkness my old friend', 'silence0001'],
    // Across two lines, with punctuation and case differences.
    ['MY OLD FRIEND I\'ve come to talk', 'silence0001'],
    ['helo darkness my old frend ive come to talk', 'silence0001'],
    ['isiklar sonmus butun sehirde', 'turkish0001'],
    ['ışıklar sönmüş bütün şehirde', 'turkish0001'],
    ['问我爱你有多深', 'chinese0001'],
    ['月亮代表我的心', 'chinese0001']
  ])
    assert.deepEqual(await find(query), [id, 'lyrics'], query);
});

test('weak, short, ambiguous or scattered lyrics matches are not played', async (t) => {
  const { find, repository, lyrics } = fixture(t);
  for (const query of [
    'darkness my friend',
    'friend talk vision hello creeping again',
    'an entirely different set of words here',
    'begin xml div span timestamp'
  ])
    assert.equal(await find(query), null, query);
  const copy = { id: 'silence0002', title: 'Another recording', artist: 'Simon' };
  repository.save(copy);
  lyrics.save(repository.findKey(copy), { syncedLyrics: songs[1].lyrics }, copy);
  assert.equal(await find('hello darkness my old friend'), null);
});

test('title and artist results are identical with and without the lyrics index', async (t) => {
  const { index, repository } = fixture(t);
  const plain = new MusicSearchIndex({ storePath: ':memory:' });
  t.after(() => plain.close());
  const tracks = [
    ...repository.list(),
    { id: 'version0001', title: 'Same Song', artist: 'One' },
    { id: 'version0002', title: 'Same Song', artist: 'Two' }
  ];
  for (const query of [
    'do i wanna know arctic monkeys',
    'arctci monkys wanna',
    'sound of silence',
    'erol evgin',
    'iste oyle bir sey',
    'medley someone',
    'same song',
    'totally unrelated song',
    ''
  ])
    assert.deepEqual(await index.search(query, tracks), await plain.search(query, tracks), query);
});

test('an unknown source stays empty instead of becoming text', (t) => {
  const { lyrics, repository } = fixture(t);
  const key = repository.findKey(songs[0]);
  lyrics.save(key, { plainLyrics: 'words', source: 'lrclib', sourceId: null }, songs[0]);
  assert.equal(lyrics.get(key).source_id, null);
});

test('only visible text is indexed, once per track', (t) => {
  const { index } = fixture(t);
  assert.equal(index.synchronizeLyrics().generated, 4);
  assert.equal(index.synchronizeLyrics().generated, 0);
  const contents = index.db
    .prepare('SELECT content FROM lyrics')
    .all()
    .map((row) => row.content);
  assert.equal(contents.length, 4);
  assert.equal(
    contents[0],
    'hello darkness my old friend ive come to talk with you again because a vision softly creeping'
  );
  assert.ok(contents.includes('你问我爱你有多深 月亮代表我的心'));
});

test('new, changed, malformed and deleted lyrics reach the index', async (t) => {
  const { db, find, repository, lyrics, index } = fixture(t);
  const phrase = 'hello darkness my old friend';
  const track = songs[1];
  assert.deepEqual(await find(phrase), [track.id, 'lyrics']);
  const key = repository.findKey(track);

  const save = (text, at) => {
    lyrics.save(key, { plainLyrics: text }, track);
    db.prepare('UPDATE track_lyrics SET updated_at = ? WHERE track_id = ?').run(at, key);
  };
  save('completely rewritten words for this song', '2027-01-01');
  assert.equal(await find(phrase), null);
  assert.deepEqual(await find('completely rewritten words for'), [track.id, 'lyrics']);

  db.prepare(
    'UPDATE track_lyrics SET ttml = \'broken\', updated_at = \'2027-01-02\' WHERE track_id = ?'
  ).run(key);
  t.mock.method(console, 'warn', () => {});
  assert.equal(await find('completely rewritten words for'), null);
  assert.equal(index.synchronizeLyrics().generated, 0, 'malformed lyrics are not parsed again');

  save(phrase, '2027-01-03');
  assert.deepEqual(await find(phrase), [track.id, 'lyrics']);
  db.prepare('DELETE FROM tracks WHERE id = ?').run(key);
  assert.equal(lyrics.get(key), null, 'deleting a track deletes its lyrics');
  assert.equal(index.synchronizeLyrics().removed, 1);
  assert.equal(await find(phrase), null);

  // A damaged index is restored from the library.
  index.db.exec('DELETE FROM lyrics');
  assert.equal(await find('月亮代表我的心'), null);
  index.synchronizeLyrics({ rebuild: true });
  assert.deepEqual(await find('月亮代表我的心'), ['chinese0001', 'lyrics']);
});

test('a failing lyrics search leaves the normal search result intact', async (t) => {
  const { index, repository } = fixture(t);
  t.mock.method(console, 'warn', () => {});
  index.lyrics = {
    versions() {
      throw new Error('disk error');
    }
  };
  const result = await index.search('hello darkness my old friend', repository.list());
  assert.equal(result.match, null);
  assert.equal(console.warn.mock.callCount(), 1);
  assert.equal((await index.search('sound of silence', repository.list())).match.id, 'silence0001');
});

test('the play pipeline reports a lyrics match as its own source', async () => {
  const {
    addTrackToCache,
    listAllCachedTracksUnique,
    updateTrackLyrics
  } = require('../src/core/musicIndex');
  const {
    initializeCachedSearch,
    searchCachedMusic
  } = require('../src/services/cacheSearchService');
  const { lyrics: syncedLyrics, ...track } = songs[1];
  addTrackToCache(track);
  updateTrackLyrics(track.id, { syncedLyrics });
  assert.equal((await initializeCachedSearch(listAllCachedTracksUnique())).lyrics.indexed, 1);
  const search = (query) => searchCachedMusic(query, listAllCachedTracksUnique());
  const found = await search('hello darkness my old friend');
  assert.deepEqual([found.track.id, found.source], [track.id, 'lyrics']);
  assert.equal((await search('sound of silence')).source, 'lexical');
});
