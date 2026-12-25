const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const {
  migrateSchema,
  openDatabase,
  schemaVersion,
  transaction
} = require('../src/database/database');
const { MIGRATIONS } = require('../src/database/schema');
const { TrackRepository } = require('../src/database/trackRepository');
const { AnalyticsRepository } = require('../src/database/analyticsRepository');

function temporaryFile(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-database-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return path.join(directory, 'bot.sqlite');
}
const track = (n, extra) => ({ id: String(n).padStart(11, '0'), title: `Song ${n}`, ...extra });

test('connections use WAL, foreign keys and a busy timeout', (t) => {
  const db = openDatabase(temporaryFile(t));
  const pragma = (name) => Object.values(db.prepare(`PRAGMA ${name}`).get())[0];
  assert.equal(pragma('journal_mode'), 'wal');
  assert.equal(pragma('foreign_keys'), 1);
  assert.equal(pragma('synchronous'), 1);
  assert.equal(pragma('busy_timeout'), 1000);
  assert.throws(
    () => db.exec('INSERT INTO track_artists VALUES(99, 0, NULL, \'Nobody\')'),
    /FOREIGN KEY/
  );
  db.close();
});

test('schema upgrades apply once, roll back on failure and reject newer databases', (t) => {
  const file = temporaryFile(t);
  const db = openDatabase(file);
  assert.equal(schemaVersion(db), MIGRATIONS.length);
  const next = [...MIGRATIONS, 'CREATE TABLE later(id)'];
  assert.throws(() => migrateSchema(db, [...next, 'CREATE TABLE broken(']));
  assert.equal(schemaVersion(db), MIGRATIONS.length);
  migrateSchema(db, next);
  migrateSchema(db, next);
  assert.equal(schemaVersion(db), next.length);
  db.close();
  assert.throws(() => openDatabase(file), /newer than this bot/);
});

test('saving merges into the matching record and keeps its internal key', (t) => {
  const db = openDatabase(temporaryFile(t));
  const repository = new TrackRepository(db);
  repository.save(track(1, { artists: [{ id: 'a', name: 'A' }], lyricsOffset: 2, custom: true }));
  const [{ key }] = repository.entries();
  repository.save({ id: track(1).id, duration: 5 });
  assert.equal(repository.count(), 1);
  assert.equal(repository.entries()[0].key, key);
  const saved = repository.findByVideoId(track(1).id);
  assert.equal(saved.duration, 5);
  assert.equal(saved.lyricsOffset, 2);
  assert.equal(saved.custom, true);
  assert.deepEqual(saved.artists, [{ id: 'a', name: 'A' }]);
  repository.save({ title: 'Unidentified', titleSan: 'x', filePath: '/x.mp3' });
  repository.save({ title: 'Renamed', titleSan: 'x', filePath: '/x.mp3' });
  assert.equal(repository.count(), 2);
  assert.equal(repository.findByTitle('x').title, 'Renamed');
  assert.equal(repository.setLyricsOffset({ titleSan: 'x' }, 4), key + 1);
  assert.equal(repository.findByTitle('x').lyricsOffset, 4);
  assert.equal(repository.setLyrics('missing', null), null);
  assert.throws(() => repository.write({ ...saved }), /UNIQUE/);
  db.close();
});

test('a failed save leaves the previous record and artists intact', (t) => {
  const db = openDatabase(temporaryFile(t));
  const repository = new TrackRepository(db);
  repository.save(track(1, { artists: [{ id: 'a', name: 'A' }] }));
  const before = repository.list();
  assert.throws(() => repository.save(track(1, { title: 'New', artists: [{ name: null }] })));
  assert.deepEqual(repository.list(), before);
  repository.save(track(2));
  assert.equal(repository.count(), 2, 'the connection remains usable');
  db.close();
});

test('readers see committed data while another connection writes', (t) => {
  const file = temporaryFile(t);
  const writer = openDatabase(file);
  const reader = openDatabase(file);
  const read = new TrackRepository(reader);
  const write = new TrackRepository(writer);
  write.save(track(1));
  transaction(writer, () => {
    write.write({ ...track(2), videoTitle: '', titleSan: '' });
    assert.equal(read.count(), 1);
    reader.exec('PRAGMA busy_timeout = 20');
    assert.throws(() => read.save(track(3)), /locked|busy/);
  });
  assert.equal(read.count(), 2);
  read.save(track(3));
  assert.equal(write.count(), 3);
  reader.close();
  writer.close();
});

test('concurrent processes lose no updates', async (t) => {
  const file = temporaryFile(t);
  openDatabase(file).close();
  const source = path.resolve(__dirname, '../src/database');
  const program = (worker) => `
    const { openDatabase, transaction } = require(${JSON.stringify(path.join(source, 'database.js'))});
    const { TrackRepository } = require(${JSON.stringify(path.join(source, 'trackRepository.js'))});
    const { AnalyticsRepository } = require(${JSON.stringify(path.join(source, 'analyticsRepository.js'))});
    const db = openDatabase(${JSON.stringify(file)});
    db.exec('PRAGMA busy_timeout = 10000');
    const tracks = new TrackRepository(db), analytics = new AnalyticsRepository(db);
    for (let i = 0; i < 100; i++) {
      tracks.save({ id: '${worker}-' + i, title: 'Song' });
      tracks.save({ id: 'shared', title: 'Shared', ['by${worker}']: i });
      transaction(db, () => analytics.increment('totals', 'playRequests'));
    }
    db.close();`;
  const codes = await Promise.all(
    ['a', 'b', 'c'].map(
      (worker) =>
        new Promise((resolve) =>
          spawn(process.execPath, ['-e', program(worker)], { stdio: 'ignore' }).on('close', resolve)
        )
    )
  );
  assert.deepEqual(codes, [0, 0, 0]);
  const db = openDatabase(file);
  const repository = new TrackRepository(db);
  assert.equal(repository.count(), 301);
  const shared = repository.findByVideoId('shared');
  assert.deepEqual([shared.bya, shared.byb, shared.byc], [99, 99, 99]);
  assert.equal(new AnalyticsRepository(db).read().counters[0].value, 300);
  db.close();
});

test('committed data survives a process that is killed without closing', (t) => {
  const file = temporaryFile(t);
  const source = path.resolve(__dirname, '../src/database');
  const child = spawnSync(process.execPath, [
    '-e',
    `const { openDatabase } = require(${JSON.stringify(path.join(source, 'database.js'))});
     const { TrackRepository } = require(${JSON.stringify(path.join(source, 'trackRepository.js'))});
     const db = openDatabase(${JSON.stringify(file)});
     new TrackRepository(db).save({ id: 'kept', title: 'Kept' });
     db.exec("BEGIN; DELETE FROM tracks;");
     process.kill(process.pid, 'SIGKILL');`
  ]);
  assert.notEqual(child.status, 0);
  const db = openDatabase(file);
  assert.equal(new TrackRepository(db).findByVideoId('kept').title, 'Kept');
  db.close();
});

test('analytics retains only the latest 200 events', (t) => {
  const db = openDatabase(temporaryFile(t));
  const analytics = new AnalyticsRepository(db);
  for (let i = 0; i < 250; i++) analytics.addEvent({ at: 'now', type: 'test', i });
  const { events } = analytics.read();
  assert.equal(events.length, 200);
  assert.deepEqual([events[0].i, events.at(-1).i], [50, 249]);
  db.close();
});

test('the library snapshot follows own writes and writes from other connections', () => {
  const library = require('../src/core/musicIndex');
  const other = openDatabase(path.join(path.dirname(library.indexPath), 'bot.sqlite'));
  library.addTrackToCache(track(1));
  assert.equal(library.listAllCachedTracksUnique().length, 1);
  library.listAllCachedTracksUnique()[0].title = 'Mutated by a caller';
  assert.equal(library.listAllCachedTracksUnique()[0].title, 'Song 1');
  new TrackRepository(other).save(track(2));
  assert.equal(library.listAllCachedTracksUnique().length, 2);
  assert.equal(library.updateTrackLyricsOffset(track(1).id, 3), true);
  assert.equal(library.updateTrackLyricsOffset('unknown', 3), false);
  assert.equal(library.listAllCachedTracksUnique()[0].lyricsOffset, 3);
  // Records whose stored ID was cut short are still found through their filename.
  library.addTrackToCache({ id: 'D9G1VOjN', title: 'Cut', filePath: '/m/D9G1VOjN_84_Cut.webm' });
  assert.equal(library.getTrackFromCache({ id: 'D9G1VOjN_84' }).title, 'Cut');
  assert.equal(library.getTrackFromCache({ id: 'unknown' }), null);
  other.close();
});
