const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const { importLyrics } = require('../src/database/lyricsImport');
const { openDatabase, schemaVersion } = require('../src/database/database');
const { MIGRATIONS } = require('../src/database/schema');
const { openLibraryDatabase } = require('../src/database/store');
const { TrackRepository } = require('../src/database/trackRepository');
const { LyricsRepository } = require('../src/database/lyricsRepository');
const { MusicSearchIndex } = require('../src/core/musicSearchIndex');
const { createTtml } = require('../src/core/ttml');

const ttml = (body, attributes = '') =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<tt xmlns="http://www.w3.org/ns/ttml"${attributes}><body><div>${body}</div></body></tt>`;
const line = (text, begin = '00:00:01.000') => `<p begin="${begin}">${text}</p>`;

// A library as the previous version left it: schema version 1, lyrics as files.
function fixture(t, { tracks, files }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-migration-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const databaseFile = path.join(directory, 'bot.sqlite');
  const db = new DatabaseSync(databaseFile);
  db.exec(`PRAGMA journal_mode = WAL; ${MIGRATIONS[0]}; PRAGMA user_version = 1`);
  const insert = db.prepare(
    `INSERT INTO tracks(video_id, title, video_title, title_san, lyrics_path)
     VALUES(?, 'Title', '', ?, ?)`
  );
  for (const [id, lyricsPath] of tracks) insert.run(id, `san_${id}`, lyricsPath);
  db.close();
  for (const [name, contents] of Object.entries(files)) {
    const file = path.join(directory, 'lyrics', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  const snapshot = () =>
    Object.fromEntries(
      fs
        .readdirSync(directory, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.join(entry.parentPath, entry.name))
        .map((file) => [path.relative(directory, file), fs.readFileSync(file, 'hex')])
    );
  const read = (callback) => {
    const opened = openDatabase(databaseFile);
    try {
      const repository = new TrackRepository(opened);
      const lyrics = new LyricsRepository(opened);
      return callback((id) => lyrics.get(repository.findKey({ id })), opened);
    } finally {
      opened.close();
    }
  };
  return { directory, databaseFile, indexPath: path.join(directory, 'index.json'), snapshot, read };
}

const styled = ttml(
  '<p begin="00:00:01.234567" end="2.5s" tts:color="red"><span begin="1.3s" end="2s">İşte </span><span begin="2s" end="2.4s">世界 🎵</span></p>\r\n<!-- note --><p begin="00:01:02.050">שלום &amp; سلام</p>',
  ' xmlns:tts="http://www.w3.org/ns/ttml#styling" xml:lang="tr"'
);

test('documents are imported byte for byte, including styling, Unicode and fractional times', (t) => {
  const generated = createTtml({ syncedLyrics: '[00:12.345]don\'t <stop>\n[00:15]Ünïcödé' }, 60);
  const library = fixture(t, {
    tracks: [
      ['aaaaaaaaaaa', 'lyrics/aaaaaaaaaaa.ttml'],
      ['bbbbbbbbbbb', 'lyrics/bbbbbbbbbbb.ttml'],
      ['ccccccccccc', 'lyrics/ccccccccccc.ttml']
    ],
    files: {
      'aaaaaaaaaaa.ttml': styled,
      'bbbbbbbbbbb.ttml': `\uFEFF${ttml('<p>Untimed</p>')}`,
      'ccccccccccc.ttml': generated
    }
  });
  const before = library.snapshot();
  const report = importLyrics({ indexPath: library.indexPath });
  assert.equal(report.imported, 3);
  assert.deepEqual(report.issues, []);
  library.read((get, db) => {
    for (const [id, status] of [
      ['aaaaaaaaaaa', 'synced'],
      ['bbbbbbbbbbb', 'plain'],
      ['ccccccccccc', 'synced']
    ]) {
      const row = get(id);
      const file = path.join('lyrics', `${id}.ttml`);
      assert.equal(Buffer.from(row.ttml, 'utf8').toString('hex'), before[file]);
      assert.deepEqual([row.status, row.source, row.source_id], [status, null, null]);
      assert.equal(library.snapshot()[file], before[file], 'the original file is kept');
    }
    const parsed = new LyricsRepository(db).read(get('aaaaaaaaaaa').track_id);
    assert.deepEqual(
      parsed.lines.map(({ timestamp, text }) => [timestamp, text]),
      [
        [1.234567, 'İşte 世界 🎵'],
        [62.05, 'שלום & سلام']
      ]
    );
  });
});

test('a dry run reports the same result without changing any library file', (t) => {
  const library = fixture(t, {
    tracks: [['aaaaaaaaaaa', 'lyrics/aaaaaaaaaaa.ttml']],
    files: { 'aaaaaaaaaaa.ttml': styled, 'zzzzzzzzzzz.ttml': styled }
  });
  const before = library.snapshot();
  const { dryRun, ...rehearsal } = importLyrics({ indexPath: library.indexPath, dryRun: true });
  assert.equal(dryRun, true);
  assert.deepEqual(library.snapshot(), before);
  const { dryRun: real, ...result } = importLyrics({ indexPath: library.indexPath });
  assert.equal(real, false);
  assert.deepEqual(result, rehearsal);
});

test('repeating the migration changes nothing and never overwrites newer lyrics', (t) => {
  const library = fixture(t, {
    tracks: [
      ['aaaaaaaaaaa', 'lyrics/aaaaaaaaaaa.ttml'],
      ['bbbbbbbbbbb', 'lyrics/bbbbbbbbbbb.ttml']
    ],
    files: { 'aaaaaaaaaaa.ttml': styled, 'bbbbbbbbbbb.ttml': ttml(line('Old')) }
  });
  importLyrics({ indexPath: library.indexPath });
  const dump = () =>
    library.read((_get, db) => [
      db.prepare('SELECT * FROM track_lyrics').all(),
      db.prepare('SELECT * FROM legacy_imports').all()
    ]);
  const first = dump();
  const repeat = importLyrics({ indexPath: library.indexPath });
  assert.deepEqual([repeat.imported, repeat.existing], [0, 2]);
  assert.deepEqual(dump(), first);

  const newer = ttml(line('New'));
  library.read((get, db) =>
    new LyricsRepository(db).saveDocument(get('bbbbbbbbbbb').track_id, newer)
  );
  const later = importLyrics({ indexPath: library.indexPath });
  assert.deepEqual([later.imported, later.existing, later.conflicting], [0, 1, 1]);
  assert.match(later.issues[0], /bbbbbbbbbbb\.ttml: differs from the database/);
  assert.equal(
    library.read((get) => get('bbbbbbbbbbb').ttml),
    newer
  );
});

test('every unresolved file and reference is reported', (t) => {
  const valid = ttml(line('Fine'));
  const library = fixture(t, {
    tracks: [
      ['missingfile', 'lyrics/missingfile.ttml'],
      ['brokenxml01', 'lyrics/brokenxml01.ttml'],
      ['invalidpath', '../outside.ttml'],
      ['byvideoid01', null],
      ['twofiles001', 'lyrics/other.ttml'],
      ['sharedfile1', 'lyrics/shared.ttml'],
      ['sharedfile2', 'lyrics/shared.ttml'],
      [null, 'lyrics/noidtrack.ttml']
    ],
    files: {
      'brokenxml01.ttml': '<tt><p>unclosed',
      'byvideoid01.ttml': valid,
      'other.ttml': valid,
      'twofiles001.ttml': ttml(line('Unused')),
      'shared.ttml': valid,
      'noidtrack.ttml': valid,
      'orphan.ttml': valid,
      'latin1.ttml': Buffer.from(ttml(line('caf\u00e9')), 'latin1'),
      'nested/deep.ttml': valid,
      'empty.ttml': ttml('<p> </p>'),
      'notes.txt': 'ignored'
    }
  });
  const report = importLyrics({ indexPath: library.indexPath });
  const { files, imported, malformed, superseded, orphaned, missingFiles, sharedFiles } = report;
  assert.deepEqual(
    { files, imported, malformed, superseded, orphaned, missingFiles, sharedFiles },
    {
      files: 10,
      imported: 4,
      malformed: 3,
      superseded: 1,
      orphaned: 2,
      missingFiles: 1,
      sharedFiles: 1
    }
  );
  assert.equal(report.importedTracks, 5);
  for (const pattern of [
    /missingfile\.ttml is missing/,
    /brokenxml01\.ttml: malformed/,
    /invalid lyrics path \.\.\/outside/,
    /byvideoid01\.ttml: matched to .* by its video ID/,
    /twofiles001\.ttml: not imported, .* uses lyrics\/other\.ttml/,
    /shared\.ttml: used by several tracks: .*sharedfile1.*sharedfile2/,
    /orphan\.ttml: orphaned/,
    /latin1\.ttml: malformed/,
    /nested\/deep\.ttml: orphaned/,
    /empty\.ttml: malformed/
  ])
    assert.ok(
      report.issues.some((issue) => pattern.test(issue)),
      String(pattern)
    );
  library.read((_get, db) => {
    const lyrics = new LyricsRepository(db);
    const key = new TrackRepository(db).findKey({ titleSan: 'san_null' });
    assert.equal(lyrics.get(key).ttml, valid, 'tracks without a video ID keep their lyrics');
  });
});

test('a failing migration leaves no imported lyrics behind', (t) => {
  const library = fixture(t, {
    tracks: [
      ['aaaaaaaaaaa', 'lyrics/aaaaaaaaaaa.ttml'],
      ['bbbbbbbbbbb', 'lyrics/bbbbbbbbbbb.ttml']
    ],
    files: { 'aaaaaaaaaaa.ttml': styled, 'bbbbbbbbbbb.ttml': styled }
  });
  const save = LyricsRepository.prototype.saveDocument;
  let calls = 0;
  t.mock.method(LyricsRepository.prototype, 'saveDocument', function (key, document, details) {
    // Corrupt the second document, which the verification has to notice.
    return save.call(this, key, ++calls === 2 ? `${document}\n` : document, details);
  });
  assert.throws(() => importLyrics({ indexPath: library.indexPath }), /Verification failed/);
  library.read((_get, db) => {
    assert.equal(db.prepare('SELECT count(*) AS n FROM track_lyrics').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM legacy_imports').get().n, 0);
  });
});

test('the bot refuses to start beside lyrics files until they have been migrated', (t) => {
  const library = fixture(t, {
    tracks: [['aaaaaaaaaaa', 'lyrics/aaaaaaaaaaa.ttml']],
    files: { 'aaaaaaaaaaa.ttml': styled }
  });
  const open = () => openLibraryDatabase(library.indexPath, { create: true });
  assert.throws(open, /migrate:lyrics/);
  const searchPath = path.join(library.directory, 'cache', 'search.sqlite');
  const running = new MusicSearchIndex({ storePath: searchPath });
  assert.throws(() => importLyrics({ indexPath: library.indexPath }), /Stop the bot/);
  running.close();

  const script = path.resolve(__dirname, '../scripts/migrate-lyrics.js');
  const run = (...options) =>
    spawnSync(process.execPath, [script, '--index', library.indexPath, ...options], {
      encoding: 'utf8'
    });
  const rehearsal = run('--dry-run');
  assert.equal(rehearsal.status, 0, rehearsal.stderr);
  assert.match(rehearsal.stdout, /not changed/);
  assert.throws(open, /migrate:lyrics/);
  const migrated = run();
  assert.equal(migrated.status, 0, migrated.stderr);
  assert.match(migrated.stdout, /imported: 1/);
  const db = open();
  assert.equal(schemaVersion(db), MIGRATIONS.length);
  db.close();
  assert.equal(run('--unknown').status, 1);
});
