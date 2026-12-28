const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { parseArguments, readLibrary, simulate } = require('../scripts/benchmark-clusters');
const { fitLibrary } = require('../scripts/clusters');
const { fitClusters, nearestCentroid, seededRandom } = require('../src/core/clustering');
const { normalizeVector } = require('../src/core/embeddings');
const { readSimilarityConfig } = require('../src/core/similarityConfig');
const { chooseSimilarTrack, sampleBySimilarity } = require('../src/core/similaritySelection');
const { ClusterRepository } = require('../src/database/clusterRepository');
const { openDatabase } = require('../src/database/database');
const { MIGRATIONS } = require('../src/database/schema');
const { TrackAnalyzer } = require('../src/services/trackAnalyzer');

const MODEL = { name: 'test', version: '1', dimensions: 8 };
const random = seededRandom(7);
// Vectors of the same group point in nearly the same direction.
const near = (group, noise = 0.2) =>
  normalizeVector(
    Array.from({ length: 8 }, (_, i) => (i === group ? 1 : 0) + noise * (random() - 0.5))
  );

function setup(t, groups = [], overrides) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-clusters-'));
  const file = path.join(directory, 'bot.sqlite');
  const db = openDatabase(file);
  t.after(() => {
    db.close();
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  const config = {
    ...readSimilarityConfig({}),
    model: MODEL,
    clusterCount: 3,
    neighborCount: 5,
    ...overrides
  };
  const analyzer = new TrackAnalyzer({ db, config, engine: null });
  const save = (key, vector) =>
    analyzer.embeddings.save(key, vector, { sha256: 'x', size: 1, mtimeMs: 1 });
  const add = (vector) => {
    const id = `video${db.prepare('SELECT count(*) AS n FROM tracks').get().n}`;
    const key = analyzer.tracks.save({ id, title: id, titleSan: id, filePath: `/${id}` });
    if (vector) save(key, vector);
    return key;
  };
  const keys = groups.map((group) => add(near(group)));
  return {
    add,
    analyzer,
    clusters: new ClusterRepository(db, MODEL),
    config,
    db,
    file,
    keys,
    save
  };
}
const GROUPS = [0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2];
const snapshot = (db) =>
  ['cluster_fit', 'clusters', 'track_clusters'].map((table) =>
    db.prepare(`SELECT * FROM ${table}`).all()
  );

test('K-Means finds separate groups and is reproducible', () => {
  const vectors = new Map(GROUPS.map((group, i) => [i + 10, near(group)]));
  const fit = fitClusters(vectors, { clusterCount: 3, seed: 42 });
  assert.deepEqual(fit.sizes, [5, 4, 3]);
  assert.deepEqual([...fit.assignments.values()], GROUPS);
  assert.deepEqual(fitClusters(vectors, { clusterCount: 3, seed: 42 }), fit);
  // Overlapping data, where the initialization matters.
  const cloud = new Map(Array.from({ length: 80 }, (_, i) => [i, near(i % 8, 3)]));
  const options = { clusterCount: 5, seed: 1, initializations: 2 };
  const overlapping = fitClusters(cloud, options);
  assert.deepEqual(fitClusters(cloud, options), overlapping);
  assert.ok(overlapping.iterations > 0);
  // It has converged: every centroid is the mean of its tracks, and every track is at the nearest.
  let inertia = 0;
  for (const [id, vector] of cloud) {
    const { index, distance } = nearestCentroid(vector, overlapping.centroids);
    assert.equal(overlapping.assignments.get(id), index);
    inertia += distance;
  }
  assert.ok(Math.abs(inertia - overlapping.inertia) < 1e-9);
  for (const [index, centroid] of overlapping.centroids.entries()) {
    const own = [...cloud].filter(([id]) => overlapping.assignments.get(id) === index);
    assert.equal(own.length, overlapping.sizes[index]);
    for (let i = 0; i < 8; i++) {
      const mean = own.reduce((sum, [, vector]) => sum + vector[i], 0) / own.length;
      assert.ok(Math.abs(centroid[i] - mean) < 1e-6);
    }
  }
});

test('small libraries, equal songs and invalid input', () => {
  const options = { clusterCount: 5, seed: 42 };
  assert.throws(() => fitClusters(new Map(), options), /no embeddings/);
  assert.deepEqual(fitClusters(new Map([[1, near(0)]]), options).sizes, [1]);
  const few = new Map([0, 1, 2].map((group) => [group, near(group)]));
  const fit = fitClusters(few, options);
  assert.deepEqual(fit.sizes, [1, 1, 1]);
  assert.equal(fit.inertia, 0);
  const same = near(0);
  const equal = new Map(Array.from({ length: 9 }, (_, i) => [i, same]));
  assert.deepEqual(fitClusters(equal, options).sizes, [9]);
  assert.throws(() => fitClusters(new Map([[1, new Float32Array([NaN])]]), options), /invalid/);
});

test('the nearest centroid is chosen by Euclidean distance', () => {
  // By angle, the first one would be closer.
  const centroids = [new Float32Array([0.1, 0]), new Float32Array([0.8, 0.4])];
  const { index, distance } = nearestCentroid(new Float32Array([1, 0]), centroids);
  assert.equal(index, 1);
  assert.ok(Math.abs(distance - 0.2) < 1e-6);
  assert.throws(() => nearestCentroid(new Float32Array(3), centroids), /dimensions/);
});

test('a fit is stored, survives a restart and is replaced as a whole', (t) => {
  const { add, clusters, config, db, file, keys } = setup(t, GROUPS);
  const skipped = add();
  const result = fitLibrary(db, config);
  assert.deepEqual(result.sizes, [5, 4, 3]);
  assert.deepEqual(
    result.skipped.map(({ track, reason }) => [track.id, reason]),
    [['video12', 'not analyzed']]
  );
  const reopened = openDatabase(file, { readOnly: true });
  const stored = new ClusterRepository(reopened, MODEL).assignments();
  const [fit, centroids] = snapshot(reopened);
  reopened.close();
  assert.deepEqual(
    keys.map((key) => stored.get(key)),
    GROUPS
  );
  assert.equal(stored.has(skipped), false);
  assert.equal(centroids.length, 3);
  assert.deepEqual(new Uint8Array(result.centroids[1].buffer), centroids[1].centroid);
  assert.deepEqual([fit[0].revision, fit[0].cluster_count, fit[0].seed], [1, 3, 42]);
  assert.deepEqual([fit[0].model_name, fit[0].model_version], ['test', '1']);
  assert.ok(Date.parse(fit[0].fitted_at));

  fitLibrary(db, { ...config, clusterCount: 2 });
  assert.equal(clusters.describe().revision, 2);
  assert.equal(new Set(clusters.assignments().values()).size, 2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM clusters').get().n, 2);
});

test('a failed fit keeps the previous clusters', (t) => {
  const { clusters, config, db } = setup(t, GROUPS);
  fitLibrary(db, config);
  const before = snapshot(db);
  // Fails after the old clusters were deleted and most of the new ones written.
  db.exec(`CREATE TRIGGER fail BEFORE UPDATE ON cluster_fit
           BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  assert.throws(() => fitLibrary(db, { ...config, clusterCount: 2 }), /disk full/);
  assert.deepEqual(snapshot(db), before);
  assert.throws(() => fitLibrary(db, { ...config, model: { ...MODEL, version: '2' } }), /analyze/);
  assert.deepEqual(snapshot(db), before);
  assert.equal(clusters.assignments().size, GROUPS.length);
});

test('new and changed songs join the nearest cluster without a new fit', (t) => {
  const { add, analyzer, clusters, config, db, keys, save } = setup(t, GROUPS);
  assert.equal(analyzer.syncGraph().clusteredTracks, 0, 'nothing was fitted yet');
  assert.equal(clusters.assignments().size, 0);
  fitLibrary(db, config);
  const [fit, centroids] = snapshot(db);

  const added = add(near(2));
  assert.equal(clusters.assignments().has(added), false);
  assert.equal(analyzer.syncGraph().clusteredTracks, 1);
  assert.equal(clusters.assignments().get(added), 2);
  save(keys[0], near(1));
  assert.equal(clusters.assignments().has(keys[0]), false, 'the old cluster is not valid anymore');
  analyzer.syncGraph();
  assert.equal(clusters.assignments().get(keys[0]), 1);
  assert.equal(analyzer.syncGraph().clusteredTracks, 0);
  // A file with a new time but the same content.
  analyzer.embeddings.touch(keys[1], { size: 1, mtimeMs: 2 });
  assert.equal(clusters.assignments().get(keys[1]), 0);
  assert.deepEqual(snapshot(db).slice(0, 2), [fit, centroids]);

  db.prepare('DELETE FROM tracks WHERE id = ?').run(added);
  assert.equal(clusters.assignments().has(added), false);
  assert.equal(snapshot(db)[2].length, GROUPS.length);
});

test('clusters of another embedding model are not used', (t) => {
  const { config, db, keys } = setup(t, GROUPS);
  fitLibrary(db, config);
  const model = { ...MODEL, version: '2' };
  const upgraded = new TrackAnalyzer({ db, config: { ...config, model }, engine: null });
  upgraded.embeddings.save(keys[0], near(0), { sha256: 'x', size: 1, mtimeMs: 1 });
  assert.equal(upgraded.syncGraph().clusteredTracks, 0);
  assert.equal(upgraded.clusters.assignments().size, 0);
  assert.equal(fitLibrary(db, { ...config, model }).skipped[0].reason, 'outdated model');
  assert.deepEqual([...upgraded.clusters.assignments()], [[keys[0], 0]]);
});

test('a problem with the clusters does not fail the analysis', (t) => {
  const { add, analyzer, config, db } = setup(t, GROUPS);
  const warn = t.mock.method(console, 'warn', () => {});
  fitLibrary(db, config);
  add(near(0));
  db.exec(`CREATE TRIGGER fail BEFORE INSERT ON track_clusters
           BEGIN SELECT RAISE(ABORT, 'broken'); END`);
  assert.equal(analyzer.syncGraph().tracks, GROUPS.length + 1);
  assert.equal(warn.mock.callCount(), 1);
  const off = new TrackAnalyzer({ db, config: { ...config, clustering: false }, engine: null });
  assert.equal(off.syncGraph().clusteredTracks, 0);
  assert.equal(warn.mock.callCount(), 1);
});

test('the bonus raises only the weight of the same cluster', () => {
  const candidates = [
    { key: 'other', similarity: 0.8, sameCluster: false },
    { key: 'same', similarity: 0.75, sameCluster: true }
  ];
  const second = Math.exp(-0.05 / 0.05);
  const other = sampleBySimilarity(candidates, 0.05, () => 0, 0.1);
  const same = sampleBySimilarity(candidates, 0.05, () => 0.9999, 0.1);
  assert.deepEqual([other.key, other.baseWeight, other.adjustedWeight], ['other', 1, 1]);
  assert.ok(Math.abs(same.baseWeight - second) < 1e-12);
  assert.ok(Math.abs(same.adjustedWeight - second * 1.1) < 1e-12);
  assert.equal(same.similarity, 0.75);
  assert.ok(Math.abs(other.selectionWeight + same.selectionWeight - 1) < 1e-12);
  assert.ok(Math.abs(same.selectionWeight - (second * 1.1) / (1 + second * 1.1)) < 1e-12);
});

// 40 songs in two overlapping groups; song 1 is the reference.
function selection(overrides) {
  const vectors = new Map(Array.from({ length: 40 }, (_, i) => [i + 1, near(i % 2, 1.5)]));
  const keys = [...vectors.keys()];
  return {
    embeddings: {
      vector: (key) => vectors.get(key) || null,
      count: () => vectors.size,
      neighbors: (key) => keys.filter((id) => id !== key).map((id) => ({ id }))
    },
    getTrack: (key) => ({ id: `v${key}`, filePath: `/${key}`, duration: 200 }),
    fileExists: () => true,
    reference: 1,
    config: { ...readSimilarityConfig({}), minSimilarity: -1, temperature: 1, ...overrides }
  };
}

test('without a bonus or clusters the selection is the same as before', () => {
  const options = selection({ clusterBonus: 0 });
  const clusterOf = (key) => key % 2;
  const choose = (extra) =>
    Array.from({ length: 200 }, (_, i) =>
      chooseSimilarTrack({ ...options, random: seededRandom(i), ...extra })
    );
  const existing = choose();
  const pick = ({ key, selectionWeight, similarity }) => [key, selectionWeight, similarity];
  assert.ok(new Set(existing.map(({ key }) => key)).size > 20);
  assert.deepEqual(choose({ clusterOf }).map(pick), existing.map(pick));
  const config = { ...options.config, clusterBonus: 5 };
  assert.deepEqual(choose({ config }).map(pick), existing.map(pick), 'no clusters');
  const unknown = (missing) => (key) => ((key === 1) === missing ? null : 0);
  for (const missing of [true, false]) {
    const found = choose({ config, clusterOf: unknown(missing) });
    assert.deepEqual(found.map(pick), existing.map(pick), 'one of the two has no cluster');
    assert.ok(found.every(({ sameCluster }) => !sameCluster));
  }
  // A high bonus prefers the own cluster, but never excludes the others.
  const same = choose({ config, clusterOf }).filter(({ sameCluster }) => sameCluster).length;
  assert.ok(same > 140 && same < 200, `${same} of 200`);
});

test('the bonus does not bypass any other rule', () => {
  const options = selection({ clusterBonus: 10, minSimilarity: 0.2, duplicateSimilarity: 0.97 });
  const { embeddings } = options;
  const similarity = (key) =>
    embeddings.vector(1).reduce((sum, value, i) => sum + value * embeddings.vector(key)[i], 0);
  const twin = 3;
  const original = embeddings.vector;
  embeddings.vector = (key) => original(key === twin ? 1 : key);
  const recent = [5, 7];
  const excluded = [9];
  for (let i = 0; i < 300; i++) {
    const { key, track } = chooseSimilarTrack({
      ...options,
      recent,
      excluded,
      random: seededRandom(i),
      clusterOf: () => 0,
      fileExists: (file) => file !== '/11',
      getTrack: (id) => ({ ...options.getTrack(id), duration: id === 13 ? 700 : 200 })
    });
    assert.ok(![1, twin, 5, 7, 9, 11, 13].includes(key), `chose ${key}`);
    assert.ok(similarity(key) >= 0.2);
    assert.equal(track.id, `v${key}`);
  }
});

test('settings have defaults and invalid ones are ignored', () => {
  const read = (env) => {
    const { clustering, clusterCount, clusterSeed, clusterBonus, minSimilarity } =
      readSimilarityConfig(env);
    return [clustering, clusterCount, clusterSeed, clusterBonus, minSimilarity];
  };
  const defaults = [true, 5, 42, 0.1, 0.6];
  assert.deepEqual(read({}), defaults);
  assert.deepEqual(
    read({
      MUSIC_CLUSTER_COUNT: '0',
      MUSIC_CLUSTER_SEED: '1.5',
      AUTOPLAY_CLUSTER_BONUS: '-0.1',
      AUTOPLAY_MIN_SIMILARITY: 'high'
    }),
    defaults
  );
  assert.deepEqual(
    read({
      MUSIC_CLUSTERING: 'false',
      MUSIC_CLUSTER_COUNT: '6',
      MUSIC_CLUSTER_SEED: '0',
      AUTOPLAY_CLUSTER_BONUS: '0',
      AUTOPLAY_MIN_SIMILARITY: '0.5'
    }),
    [false, 6, 0, 0, 0.5]
  );
  const { neighborCount, duplicateSimilarity } = readSimilarityConfig({});
  assert.deepEqual([neighborCount, duplicateSimilarity], [15, 0.985]);
});

test('a library with embeddings gets the new tables and keeps its data', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-upgrade-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'bot.sqlite');
  const old = new DatabaseSync(file);
  old.exec(`${MIGRATIONS.slice(0, 3).join(';')}; PRAGMA user_version = 3;
    INSERT INTO tracks(video_title, title, title_san) VALUES('Song', 'Song', 'Song');
    INSERT INTO track_embeddings VALUES(1, zeroblob(32), 8, 'test', '1', 'x', 1, 1, 'now')`);
  const before = old.prepare('SELECT * FROM track_embeddings').all();
  old.close();
  const db = openDatabase(file);
  assert.deepEqual(db.prepare('SELECT * FROM track_embeddings').all(), before);
  assert.deepEqual(snapshot(db), [[], [], []]);
  db.close();
});

test('the comparison is reproducible and changes nothing', (t) => {
  const { analyzer, config, db } = setup(t, GROUPS, { minSimilarity: -1 });
  analyzer.syncGraph();
  fitLibrary(db, config);
  const before = db.prepare('SELECT total_changes() AS n').get().n;
  const library = readLibrary(db, config, () => true);
  const options = { walks: 20, steps: 30, seed: 1 };
  const result = simulate(library, config, options);
  assert.deepEqual(simulate(library, config, options), result);
  assert.ok(Math.abs(result.sameCluster + result.crossCluster - 1) < 1e-12);
  assert.ok(result.uniqueTracks <= GROUPS.length && result.repeated > 0);
  assert.equal(result.unavailable, 0);
  const strict = simulate(library, { ...config, minSimilarity: 1 }, options);
  assert.equal(strict.fallback, 1);
  const gone = simulate(
    readLibrary(db, config, () => false),
    config,
    options
  );
  assert.deepEqual([gone.fallback, gone.unavailable], [1, 1]);
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n, before);
  assert.deepEqual(parseArguments(['--walks', '5']), { walks: 5, steps: 50, seed: 1 });
  assert.throws(() => parseArguments(['--walk', '5']), /Unknown/);
  assert.throws(() => parseArguments(['--steps']), /Invalid/);
});
