const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { importLegacyData } = require('../src/database/legacyImport');
const { openDatabase } = require('../src/database/database');
const { openLibraryDatabase } = require('../src/database/store');
const { TrackRepository } = require('../src/database/trackRepository');
const { MusicMetadataRepository } = require('../src/database/musicMetadataRepository');
const { MusicSearchIndex } = require('../src/core/musicSearchIndex');
const { normalizeTrack } = require('../src/core/trackModel');
const { LyricsRepository } = require('../src/database/lyricsRepository');

const analyticsService = path.resolve(__dirname, '../src/services/analyticsService.js');

function fixture(t, { tracks = [], library, metadata, analytics } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-import-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const name of ['music', 'cache', 'stats']) fs.mkdirSync(path.join(directory, name));
  const indexPath = path.join(directory, 'index.json');
  const write = (file, value) =>
    fs.writeFileSync(
      path.join(directory, file),
      typeof value === 'string' ? value : JSON.stringify(value)
    );
  write('index.json', library ?? { version: 2, tracks });
  if (metadata) write('cache/youtube-music-cache.json', metadata);
  if (analytics) write('stats/analytics.json', analytics);
  const read = (callback) => {
    const db = openDatabase(path.join(directory, 'bot.sqlite'), { readOnly: true });
    try {
      return callback(db);
    } finally {
      db.close();
    }
  };
  return {
    directory,
    indexPath,
    read,
    list: () => read((db) => new TrackRepository(db).list()),
    files: () =>
      Object.fromEntries(
        fs
          .readdirSync(directory, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => path.join(entry.parentPath, entry.name))
          .map((file) => [path.relative(directory, file), fs.readFileSync(file, 'hex')])
      )
  };
}

const fullTrack = {
  id: 'bpOSxM0rNPM',
  title: 'Do I Wanna Know?',
  artist: 'Arctic Monkeys',
  artists: [
    { id: 'UC1', name: 'Arctic Monkeys' },
    { id: null, name: 'Guest' }
  ],
  album: 'AM',
  year: 2013,
  videoTitle: 'Arctic Monkeys - Do I Wanna Know? (Official Video)',
  displayTitle: 'Arctic Monkeys - Do I Wanna Know?',
  titleSan: 'Do_I_Wanna_Know',
  filePath: '/app/data/music/bpOSxM0rNPM_Do_I_Wanna_Know.webm',
  url: 'https://www.youtube.com/watch?v=bpOSxM0rNPM',
  duration: 266.5,
  thumbnail: 'https://i/1.jpg',
  artworkUrl: 'https://i/2.jpg',
  musicId: 'pqrUQrAcfo4',
  metadataSource: 'youtube-music',
  lyricsOffset: -2,
  custom: { kept: [1, 'İ 世界'] }
};
const counter = (values) => ({
  attempts: 0,
  successes: 0,
  failures: 0,
  totalDurationMs: 0,
  totalBytes: 0,
  errors: {},
  ...values
});
const analytics = {
  version: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-02-01T00:00:00.000Z',
  totals: { playRequests: 7, totalPlayedMs: 5000000000 },
  cacheHitsBySource: { lexical: 3 },
  playOutcomesBySource: { cache: 3 },
  playFailuresByReason: { 'download-failed': 1 },
  playbackBySource: { cache: 3 },
  metadata: {
    pipelines: 4,
    attempts: {
      withoutCookies: counter({ attempts: 4, failures: 1, errors: { restricted: 1 } }),
      withCookies: counter({ attempts: 1, successes: 1 })
    }
  },
  downloads: {
    pipelines: 2,
    attempts: {
      withoutCookies: {
        preferredAudio: counter({ attempts: 2, totalBytes: 9e9, name: 'preferred audio-only format' })
      },
      withCookies: {}
    }
  },
  recentEvents: [{ at: '2026-01-02T00:00:00.000Z', type: 'cache-hit', source: 'lexical' }]
};

test('import preserves every field, cached lookup and statistic without touching the JSON files', (t) => {
  const metadata = {
    bpOSxM0rNPM: { at: 1767225600000, metadata: { title: 'Song', artists: [{ name: 'A' }] } },
    nomusic1234: { at: 1767225600001, metadata: null }
  };
  const plain = { id: null, title: 'Old file', titleSan: 'Old_file', filePath: '/music/Old_file.mp3' };
  const library = fixture(t, { tracks: [fullTrack, plain], metadata, analytics });
  const before = library.files();
  const report = importLegacyData({ indexPath: library.indexPath });
  assert.equal(report.sources.library.imported, 2);
  assert.equal(report.sources['music-metadata'].imported, 2);
  assert.deepEqual(library.list(), [fullTrack, normalizeTrack(plain)]);
  library.read((db) => {
    const cache = new MusicMetadataRepository(db);
    for (const [id, entry] of Object.entries(metadata)) assert.deepEqual(cache.get(id), entry);
  });
  const after = library.files();
  for (const [file, contents] of Object.entries(before)) assert.equal(after[file], contents, file);

  // The statistics must read back exactly as the JSON-based service returned them.
  const env = { ...process.env, MUSIC_INDEX_PATH: library.indexPath, ANALYTICS_DISABLED: 'false' };
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(
    process.execPath,
    ['-e', `console.log(JSON.stringify(require(${JSON.stringify(analyticsService)}).getAnalyticsSnapshot()))`],
    { env, encoding: 'utf8' }
  );
  assert.equal(child.status, 0, child.stderr);
  const snapshot = JSON.parse(child.stdout.trim().split('\n').at(-1));
  assert.equal(snapshot.totals.tracksStarted, 0, 'missing counters default to zero');
  assert.equal(snapshot.totals.totalPlayedMs, 5000000000);
  assert.equal(snapshot.createdAt, analytics.createdAt);
  for (const key of ['cacheHitsBySource', 'playFailuresByReason', 'recentEvents'])
    assert.deepEqual(snapshot[key], analytics[key]);
  assert.deepEqual(snapshot.metadata.attempts, analytics.metadata.attempts);
  assert.deepEqual(snapshot.downloads.attempts, analytics.downloads.attempts);
});

test('rerunning imports nothing twice and never overwrites newer database changes', (t) => {
  const library = fixture(t, { tracks: [fullTrack], analytics });
  importLegacyData({ indexPath: library.indexPath });
  const db = openDatabase(path.join(library.directory, 'bot.sqlite'));
  new TrackRepository(db).save({ id: fullTrack.id, title: 'Corrected' });
  db.close();
  const repeat = importLegacyData({ indexPath: library.indexPath });
  assert.ok(repeat.sources.library.alreadyImported);
  assert.deepEqual(repeat.issues, []);
  fs.writeFileSync(library.indexPath, JSON.stringify({ version: 2, tracks: [fullTrack, {}] }));
  assert.match(importLegacyData({ indexPath: library.indexPath }).issues[0], /changed after/);

  // Even without the import record, existing tracks and statistics win.
  const raw = openDatabase(path.join(library.directory, 'bot.sqlite'));
  raw.exec('DELETE FROM legacy_imports');
  raw.close();
  const forced = importLegacyData({ indexPath: library.indexPath });
  assert.equal(forced.sources.library.existing, 1);
  assert.equal(forced.sources.analytics.imported, 0);
  assert.deepEqual(library.list().map((track) => track.title), ['Corrected']);
});

test('dry run validates everything and writes nothing', (t) => {
  const library = fixture(t, { tracks: [fullTrack, null], analytics });
  const before = library.files();
  const report = importLegacyData({ indexPath: library.indexPath, dryRun: true });
  assert.equal(report.sources.library.imported, 1);
  assert.equal(report.sources.library.skipped, 1);
  assert.deepEqual(library.files(), before);
});

test('malformed and duplicate records are reported and never lost silently', (t) => {
  const library = fixture(t, {
    tracks: [
      { id: 'aaaaaaaaaaa', title: 'First', titleSan: 'a', artist: null, duration: '200' },
      { id: 'aaaaaaaaaaa', title: 'Second', titleSan: 'a', artist: 'Only here' },
      { id: 'bbbbbbbbbbb', title: 'Same file', filePath: '/music/x.webm', year: { bad: 1 } },
      { id: 'short', title: 'Malformed ID', filePath: '/music/x.webm', lyrics: '../escape.ttml' },
      { title: 'No ID', titleSan: 'song', filePath: '/music/song.mp3' },
      { title: 'No ID', titleSan: 'song', filePath: '/music/song.webm' },
      'garbage',
      {}
    ],
    metadata: { ok: { at: 5, metadata: null }, bad: { at: 'x' }, worse: null },
    analytics: { totals: { playRequests: 'many', cacheHits: 2 }, surprise: 1, recentEvents: [null] }
  });
  const { sources, issues } = importLegacyData({ indexPath: library.indexPath });
  const { imported, merged, skipped, records } = sources.library;
  assert.deepEqual({ imported, merged, skipped }, { imported: 5, merged: 1, skipped: 2 });
  assert.equal(imported + merged + skipped, records);
  const tracks = library.list();
  assert.equal(tracks[0].title, 'First');
  assert.equal(tracks[0].artist, 'Only here');
  assert.equal(tracks[0].duration, 200);
  assert.deepEqual(tracks.slice(1, 3).map((track) => track.id), ['bbbbbbbbbbb', 'short']);
  assert.equal(sources['music-metadata'].skipped, 2);
  for (const pattern of [
    /track 2 .*merged/,
    /track 3 .*dropped year/,
    /track 4 .*invalid lyrics path/,
    /track 7: skipped/,
    /metadata cache bad/,
    /totals\.playRequests/,
    /unknown field surprise/,
    /malformed recent event/
  ])
    assert.ok(issues.some((issue) => pattern.test(issue)), String(pattern));
});

test('version 1 embedded lyrics become stored TTML documents', (t) => {
  const library = fixture(t, {
    library: {
      version: 1,
      tracks: [
        {
          id: 'bpOSxM0rNPM',
          title: 'Song',
          duration: 20,
          lyrics: { status: 'found', syncedLyrics: [{ time: 1.123, text: 'İ & <hello>' }] }
        },
        { id: 'plaintrack1', title: 'Plain', lyrics: { plainLyrics: 'Plain & simple\n你好' } },
        { id: 'nomusic1234', title: 'A movie', lyrics: { status: 'not_found' } }
      ]
    }
  });
  importLegacyData({ indexPath: library.indexPath, dryRun: true });
  assert.equal(fs.existsSync(path.join(library.directory, 'lyrics')), false);
  importLegacyData({ indexPath: library.indexPath });
  library.read((db) => {
    const tracks = new TrackRepository(db);
    const lyrics = new LyricsRepository(db);
    const read = (id) => lyrics.read(tracks.findKey({ id }));
    assert.equal(read('bpOSxM0rNPM').lines[0].timestamp, 1.123);
    assert.equal(read('plaintrack1').plainLyrics, 'Plain & simple\n你好');
    assert.equal(read('nomusic1234'), null);
  });
  assert.equal(fs.existsSync(path.join(library.directory, 'lyrics')), false);
});

test('a corrupt library aborts everything; corrupt derived files are reported and kept', (t) => {
  const broken = fixture(t, { library: '{broken', analytics });
  const before = broken.files();
  assert.throws(() => importLegacyData({ indexPath: broken.indexPath }), /index\.json/);
  assert.deepEqual(broken.files(), before, 'no partial database remains');

  const partial = fixture(t, { tracks: [fullTrack], metadata: '{broken', analytics: '{broken' });
  const { issues } = importLegacyData({ indexPath: partial.indexPath });
  assert.equal(issues.filter((issue) => /not valid JSON/.test(issue)).length, 2);
  assert.equal(partial.list().length, 1);
});

test('failed lyrics conversion rolls the whole import back', (t) => {
  const library = fixture(t, {
    tracks: [fullTrack, { id: 'plaintrack1', title: 'Plain', lyrics: { plainLyrics: 'not XML \u0001' } }]
  });
  assert.throws(() => importLegacyData({ indexPath: library.indexPath }));
  assert.equal(fs.existsSync(path.join(library.directory, 'bot.sqlite')), false);
});

test('import refuses a running bot and a library that still needs the layout migration', (t) => {
  const library = fixture(t, { tracks: [fullTrack] });
  const running = new MusicSearchIndex({
    storePath: path.join(library.directory, 'cache', 'search.sqlite')
  });
  assert.throws(() => importLegacyData({ indexPath: library.indexPath }), /Stop the bot/);
  running.close();
  const stray = path.join(library.directory, 'song.webm');
  fs.writeFileSync(stray, 'audio');
  assert.throws(() => importLegacyData({ indexPath: library.indexPath }), /migrate:layout/);
  assert.equal(fs.existsSync(path.join(library.directory, 'bot.sqlite')), false);
});

test('the bot refuses to start beside unmigrated JSON instead of using an empty library', (t) => {
  const library = fixture(t, { tracks: [fullTrack], analytics });
  const open = () => openLibraryDatabase(library.indexPath, { create: true });
  assert.throws(open, /migrate:sqlite/);
  assert.equal(fs.existsSync(path.join(library.directory, 'bot.sqlite')), false);
  importLegacyData({ indexPath: library.indexPath });
  open().close();
  fs.unlinkSync(library.indexPath);
  open().close();
});

test('the existing search index is reused without reindexing', async (t) => {
  const library = fixture(t, { tracks: [fullTrack, { id: 'plaintrack1', title: 'Plain song' }] });
  const storePath = path.join(library.directory, 'cache', 'search.sqlite');
  const before = new MusicSearchIndex({ storePath });
  before.synchronize(JSON.parse(fs.readFileSync(library.indexPath, 'utf8')).tracks);
  before.close();
  importLegacyData({ indexPath: library.indexPath });
  const index = new MusicSearchIndex({ storePath });
  try {
    const tracks = library.list();
    const { generated, removed, indexed } = index.synchronize(tracks);
    assert.deepEqual({ generated, removed, indexed }, { generated: 0, removed: 0, indexed: 2 });
    assert.equal((await index.search('arctic monkeys wanna', tracks)).match.id, fullTrack.id);
  } finally {
    index.close();
  }
});
