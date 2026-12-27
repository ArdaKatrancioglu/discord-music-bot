const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { analyzeLibrary, parseArguments } = require('../scripts/embeddings');
const { EssentiaEngine } = require('../src/core/essentiaEngine');
const { readSimilarityConfig } = require('../src/core/similarityConfig');
const { openDatabase } = require('../src/database/database');
const { MIGRATIONS } = require('../src/database/schema');
const { DatabaseSync } = require('node:sqlite');
const { TrackAnalyzer } = require('../src/services/trackAnalyzer');

// Speaks the protocol of essentia_worker.py. The embedding depends on the content of the file.
const FAKE_WORKER = `
const fs = require('fs');
const say = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
fs.appendFileSync(__dirname + '/starts', 'x');
say({ ready: true, embedding_model_load_ms: 5 });
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { path } = JSON.parse(line);
  const content = fs.readFileSync(path, 'utf8');
  if (content === 'crash') process.exit(3);
  if (content === 'hang') return;
  if (!content.startsWith('audio')) return say({ ok: false, audio: true, error: 'cannot decode' });
  const vector = Float32Array.from({ length: 1280 }, (_, i) =>
    1 + Math.sin((i + 1) * (content.charCodeAt(5) + content.length)));
  say({ ok: true, embedding_total_ms: 1, embedding: Buffer.from(vector.buffer).toString('base64') });
}).on('close', () => process.exit(0));
`;

function setup(t, names, overrides) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-embeddings-'));
  const file = (name) => path.join(directory, name);
  fs.writeFileSync(file('worker.js'), FAKE_WORKER);
  const config = {
    ...readSimilarityConfig({}),
    python: process.execPath,
    modelPath: file('worker.js'),
    workerScript: file('worker.js'),
    neighborCount: 3,
    ...overrides
  };
  const db = openDatabase(file('bot.sqlite'));
  const engine = new EssentiaEngine(config);
  const analyzer = new TrackAnalyzer({ db, config, engine });
  const keys = {};
  for (const name of names) {
    fs.writeFileSync(file(name), `audio${name}`);
    keys[name] = analyzer.tracks.save({
      id: name,
      title: name,
      titleSan: name,
      filePath: file(name)
    });
  }
  t.after(async () => {
    const child = engine.running?.child;
    engine.close();
    if (child && child.exitCode === null) await new Promise((done) => child.once('close', done));
    db.close();
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  return {
    analyzer,
    config,
    db,
    engine,
    file,
    keys,
    starts: () => fs.statSync(file('starts')).size
  };
}
const quiet = (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
};
const edgeCount = (db) => db.prepare('SELECT count(*) AS n FROM track_neighbors').get().n;

test('the library is analyzed once with a single engine and unchanged tracks are skipped', async (t) => {
  quiet(t);
  const { analyzer, db, keys, file, starts } = setup(t, ['a', 'b', 'c', 'd', 'e']);
  const before = fs.readFileSync(file('a'));
  const first = await analyzeLibrary(analyzer);
  assert.deepEqual([first.analyzed, first.failed], [5, 0]);
  assert.equal(starts(), 1);
  assert.equal(edgeCount(db), 15);
  const second = await analyzeLibrary(analyzer);
  assert.deepEqual([second.analyzed, second.current], [0, 5]);
  assert.deepEqual(await analyzer.analyze(keys.a), { status: 'current' });
  assert.equal(starts(), 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM track_embeddings').get().n, 5);
  assert.deepEqual(fs.readFileSync(file('a')), before);
  const stored = analyzer.embeddings.describe(keys.a);
  assert.deepEqual([stored.dimensions, stored.model_name], [1280, 'discogs-effnet']);
  assert.equal((await analyzeLibrary(analyzer, { force: true })).analyzed, 5);
});

test('only changed content and another model version cause a new analysis', async (t) => {
  quiet(t);
  const { analyzer, config, db, engine, file, keys } = setup(t, ['a', 'b']);
  await analyzeLibrary(analyzer);
  const later = new Date(Date.now() + 60000);
  fs.utimesSync(file('a'), later, later);
  assert.equal((await analyzer.inspect(keys.a)).status, 'current', 'same content, new time');
  fs.writeFileSync(file('a'), 'audioCHANGED');
  assert.equal((await analyzer.inspect(keys.a)).reason, 'file-changed');
  assert.equal((await analyzeLibrary(analyzer)).analyzed, 1);

  const upgraded = new TrackAnalyzer({
    db,
    engine,
    config: { ...config, model: { ...config.model, version: 'next' } }
  });
  assert.equal((await upgraded.inspect(keys.a)).reason, 'model-changed');
  assert.equal(upgraded.embeddings.vector(keys.a), null, 'models are never mixed');
  await upgraded.analyze(keys.a);
  assert.equal(upgraded.syncGraph().tracks, 1);
  assert.equal(edgeCount(db), 0);
  assert.equal((await analyzeLibrary(upgraded)).analyzed, 1);
  assert.equal(edgeCount(db), 2);
});

test('missing, corrupt and crashing files do not stop the analysis', async (t) => {
  quiet(t);
  const { analyzer, file, starts } = setup(t, ['a', 'gone', 'broken', 'crash', 'z']);
  fs.rmSync(file('gone'));
  fs.writeFileSync(file('broken'), 'text');
  fs.writeFileSync(file('crash'), 'crash');
  const result = await analyzeLibrary(analyzer);
  assert.deepEqual([result.analyzed, result.failed, result.missing], [2, 2, 1]);
  assert.equal(starts(), 2, 'restarted after the crash');
  assert.equal((await analyzeLibrary(analyzer, { dryRun: true })).pending, 2);
});

test('a dry run changes nothing and does not need the engine', async (t) => {
  quiet(t);
  const { analyzer, db, file } = setup(t, ['a', 'b']);
  assert.equal((await analyzeLibrary(analyzer, { dryRun: true })).pending, 2);
  assert.equal(analyzer.embeddings.count(), 0);
  assert.equal(edgeCount(db), 0);
  assert.equal(fs.existsSync(file('starts')), false);
});

test('an unusable engine ends the run, and a stuck one is stopped', async (t) => {
  quiet(t);
  const { analyzer, engine, file, keys } = setup(t, ['a', 'b', 'c', 'd'], { trackTimeoutMs: 1500 });
  fs.writeFileSync(file('b'), 'hang');
  await analyzer.analyze(keys.a);
  await assert.rejects(analyzer.analyze(keys.b), /in time/);
  assert.equal((await analyzer.analyze(keys.c)).status, 'analyzed', 'a new process continues');
  engine.close();
  engine.config = { ...engine.config, python: file('nothing') };
  for (const name of ['e', 'f'])
    analyzer.tracks.save({ id: name, title: name, titleSan: name, filePath: file('a') });
  await assert.rejects(analyzeLibrary(analyzer, { force: true }), /not installed/);
});

test('an interrupted analysis keeps its results and continues', async (t) => {
  quiet(t);
  const { analyzer, db, keys } = setup(t, ['a', 'b', 'c', 'd', 'e']);
  const signal = {
    checks: 0,
    // Ctrl+C after two tracks: five checks while looking for work, one before each track.
    get stopped() {
      return ++this.checks > 7;
    }
  };
  const first = await analyzeLibrary(analyzer, {}, signal);
  assert.equal(first.interrupted, true);
  assert.equal(first.analyzed, 2);
  // Killed between an embedding and the graph update.
  await analyzer.analyze(keys.c);
  const second = await analyzeLibrary(analyzer);
  assert.deepEqual([second.analyzed, second.current], [2, 3]);
  assert.equal(edgeCount(db), 15);
});

test('deleting a track removes its embedding and edges, and the graph recovers', async (t) => {
  quiet(t);
  const { analyzer, db, keys } = setup(t, ['a', 'b', 'c', 'd', 'e', 'f']);
  await analyzeLibrary(analyzer);
  db.prepare('DELETE FROM tracks WHERE id = ?').run(keys.a);
  assert.equal(analyzer.embeddings.describe(keys.a), null);
  assert.equal(
    db
      .prepare('SELECT count(*) AS n FROM track_neighbors WHERE track_id = ? OR neighbor_id = ?')
      .get(keys.a, keys.a).n,
    0
  );
  analyzer.syncGraph();
  assert.equal(edgeCount(db), 15);
});

test('a graph update notices embeddings that another process stored meanwhile', async (t) => {
  quiet(t);
  const { analyzer, db, keys } = setup(t, ['a', 'b', 'c', 'd', 'e']);
  for (const name of ['a', 'b', 'c', 'd']) await analyzer.analyze(keys[name]);
  await analyzer.analyze(keys.e);
  const late = analyzer.embeddings.vector(keys.e);
  db.prepare('DELETE FROM track_embeddings WHERE track_id = ?').run(keys.e);
  const { embeddings } = analyzer;
  const readEdges = embeddings.edges.bind(embeddings);
  let raced = false;
  embeddings.edges = () => {
    const edges = readEdges();
    if (!raced) {
      raced = true;
      embeddings.save(keys.e, late, { sha256: 'x', size: 1, mtimeMs: 1 });
    }
    return edges;
  };
  assert.equal(analyzer.syncGraph().tracks, 5);
  assert.equal(edgeCount(db), 15);
});

test('an existing library is upgraded without losing tracks', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-upgrade-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'bot.sqlite');
  const old = new DatabaseSync(file);
  old.exec(`${MIGRATIONS[0]}; ${MIGRATIONS[1]}; PRAGMA user_version = 2;
    INSERT INTO tracks(video_title, title, title_san) VALUES('Song', 'Song', 'Song')`);
  old.close();
  const db = openDatabase(file);
  assert.equal(db.prepare('SELECT title FROM tracks').get().title, 'Song');
  assert.equal(edgeCount(db), 0);
  db.close();
});

test('command-line options are validated', () => {
  assert.deepEqual(parseArguments(['similar', 'some', 'song', '--limit', '3']).text, [
    'some',
    'song'
  ]);
  assert.equal(parseArguments(['analyze', '--track', 'x']).track, 'x');
  assert.throws(() => parseArguments(['analyze', '--dryrun']), /--dryrun/);
  assert.throws(() => parseArguments(['analyze', '--limit', 'many']), /--limit/);
});

test('the background queue is sequential and survives a crashing worker', async (t) => {
  quiet(t);
  const { addTrackToCache } = require('../src/core/musicIndex');
  const { EmbeddingQueue } = require('../src/services/embeddingService');
  const { config } = setup(t, []);
  const workers = [];
  const queue = new EmbeddingQueue({
    config,
    startDelayMs: 5,
    idleExitMs: 20,
    spawnWorker() {
      const worker = Object.assign(new EventEmitter(), {
        connected: true,
        received: [],
        send(message) {
          this.received.push(message.key);
          setTimeout(() => {
            if (workers.length === 1) this.emit('exit', 1);
            else
              this.emit('message', {
                status: 'analyzed',
                details: { embedding_total_ms: 1 },
                graph: {}
              });
          }, 2);
        },
        disconnect() {
          this.connected = false;
        }
      });
      workers.push(worker);
      return worker;
    }
  });
  const tracks = ['queue000001', 'queue000002', 'queue000003'].map((id) =>
    addTrackToCache({ id, title: id, titleSan: id, filePath: `/${id}` })
  );
  assert.deepEqual(
    tracks.map((track) => queue.schedule(track)),
    [true, true, true]
  );
  assert.equal(queue.schedule(tracks[0]), false, 'the same track only once');
  assert.equal(queue.schedule({ id: 'unknown', titleSan: 'unknown' }), false);
  assert.equal(workers.length, 0, 'nothing starts right away');
  // The queue does not keep the process alive, so wait with a timer of our own.
  await new Promise((done) => setTimeout(done, 250));
  assert.deepEqual(
    workers.map((worker) => worker.received.length),
    [1, 2]
  );
  assert.equal(workers[1].connected, false, 'unloaded when idle');
  assert.equal(queue.worker, null);

  const failing = new EmbeddingQueue({
    config,
    startDelayMs: 0,
    spawnWorker() {
      throw new Error('no memory');
    }
  });
  failing.schedule(tracks[0]);
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(failing.current, null);
  const off = new EmbeddingQueue({ config: { ...config, modelPath: '/nothing' } });
  assert.equal(off.schedule(tracks[0]), false);
});
