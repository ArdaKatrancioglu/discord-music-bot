const test = require('node:test');
const assert = require('node:assert/strict');
const {
  cosineSimilarity,
  deserializeEmbedding,
  normalizeVector,
  serializeEmbedding
} = require('../src/core/embeddings');
const { nearestNeighbors, planGraphUpdate } = require('../src/core/similarityGraph');
const { chooseSimilarTrack, sampleBySimilarity } = require('../src/core/similaritySelection');
const { readSimilarityConfig } = require('../src/core/similarityConfig');

// Deterministic pseudo-random numbers, so that failures can be repeated.
function generator(seed) {
  return () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
}
const random = generator(1);
const vector = () => normalizeVector(Array.from({ length: 16 }, () => random() - 0.3));
const vectorsOf = (count) => new Map(Array.from({ length: count }, (_, i) => [i + 1, vector()]));
const exactGraph = (vectors, k) =>
  new Map([...vectors.keys()].map((id) => [id, nearestNeighbors(vectors, id, k)]));
function update(vectors, edges, k) {
  const changes = planGraphUpdate(vectors, edges, k);
  for (const [id, list] of changes) {
    if (list.length) edges.set(id, list);
    else edges.delete(id);
  }
  return changes;
}
// What storing a new embedding does to the edges.
function detach(edges, id) {
  edges.delete(id);
  for (const [other, list] of edges)
    edges.set(
      other,
      list.filter((neighbor) => neighbor.id !== id)
    );
}

test('embeddings survive serialization, also from an unaligned buffer', () => {
  const original = vector();
  const bytes = serializeEmbedding(original);
  assert.equal(bytes.byteLength, 64);
  assert.deepEqual(deserializeEmbedding(bytes, 16), original);
  const shifted = Buffer.concat([Buffer.from([1]), bytes]).subarray(1);
  assert.deepEqual(deserializeEmbedding(shifted, 16), original);
  assert.throws(() => deserializeEmbedding(bytes, 17), /Expected 17/);
});

test('vectors are normalized to length one', () => {
  const [a, b] = normalizeVector([3, 4]);
  assert.ok(Math.abs(a - 0.6) < 1e-6 && Math.abs(b - 0.8) < 1e-6);
  assert.throws(() => normalizeVector([0, 0]));
  assert.throws(() => normalizeVector([1, NaN]));
  assert.throws(() => normalizeVector([1, Infinity]));
});

test('cosine similarity covers equal, unrelated and opposite directions', () => {
  const x = normalizeVector([2, 0]);
  assert.equal(cosineSimilarity(x, normalizeVector([5, 0])), 1);
  assert.equal(cosineSimilarity(x, normalizeVector([0, 1])), 0);
  assert.equal(cosineSimilarity(x, normalizeVector([-1, 0])), -1);
  assert.throws(() => cosineSimilarity(x, normalizeVector([1, 1, 1])));
});

test('the graph holds the exact nearest neighbors without self-references', () => {
  const vectors = vectorsOf(40);
  const edges = new Map();
  update(vectors, edges, 5);
  for (const [id, list] of edges) {
    const expected = [...vectors.keys()]
      .filter((other) => other !== id)
      .map((other) => cosineSimilarity(vectors.get(id), vectors.get(other)))
      .sort((a, b) => b - a)
      .slice(0, 5);
    assert.deepEqual(
      list.map((neighbor) => neighbor.similarity),
      expected
    );
    assert.ok(list.every((neighbor) => neighbor.id !== id));
  }
  assert.equal(planGraphUpdate(vectors, edges, 5).size, 0, 'nothing left to do');
});

test('small libraries link every pair', () => {
  assert.equal(planGraphUpdate(new Map(), new Map(), 5).size, 0);
  const vectors = vectorsOf(1);
  assert.deepEqual([...planGraphUpdate(vectors, new Map(), 5).values()].flat(), []);
  const edges = new Map();
  update(vectorsOf(3), edges, 5);
  assert.deepEqual(
    [...edges.values()].map((list) => list.length),
    [2, 2, 2]
  );
});

test('incremental updates equal a full rebuild', () => {
  const vectors = vectorsOf(60);
  const edges = new Map();
  update(vectors, edges, 6);
  let nextId = 61;
  for (let step = 0; step < 60; step++) {
    const ids = [...vectors.keys()];
    const chosen = ids[Math.floor(random() * ids.length)];
    if (step % 3 === 0) vectors.set(nextId++, vector());
    else if (step % 3 === 1) {
      vectors.set(chosen, vector());
      detach(edges, chosen);
    } else {
      vectors.delete(chosen);
      detach(edges, chosen);
    }
    // Several changes can come together, as after an interruption.
    if (step % 4 === 3) continue;
    const changes = update(vectors, edges, 6);
    assert.deepEqual(new Map([...edges].sort(([a], [b]) => a - b)), exactGraph(vectors, 6));
    assert.ok(changes.size < vectors.size, 'does not rewrite the whole graph');
  }
});

test('changing the neighbor count and outdated models repair the graph', () => {
  const vectors = vectorsOf(20);
  const edges = new Map();
  update(vectors, edges, 5);
  update(vectors, edges, 8);
  assert.deepEqual(edges, exactGraph(vectors, 8));
  update(vectors, edges, 3);
  assert.deepEqual(edges, exactGraph(vectors, 3));
  // An embedding of another model is not among the vectors, but its edges are still stored.
  vectors.delete(7);
  update(vectors, edges, 3);
  assert.deepEqual(edges, exactGraph(vectors, 3));
});

test('sampling prefers similar tracks without always choosing the closest', () => {
  const candidates = [0.9, 0.85, 0.6].map((similarity, key) => ({ key, similarity }));
  const count = (temperature) => {
    const counts = [0, 0, 0];
    for (let i = 0; i < 4000; i++)
      counts[sampleBySimilarity(candidates, temperature, random).key]++;
    return counts;
  };
  const [first, second, third] = count(0.05);
  assert.ok(first > second && second > third, `${first} ${second} ${third}`);
  // exp(-1) for the second one: about 73% to 27%.
  assert.ok(Math.abs(first / (first + second) - 0.731) < 0.04);
  assert.ok(Math.min(...count(10)) > 1100, 'a high temperature is nearly uniform');
  assert.equal(count(0.001)[0], 4000);
  assert.equal(sampleBySimilarity([], 1), null);
  assert.equal(sampleBySimilarity(candidates, 0.05, () => 0.9999999).key, 2);
});

function library(vectors, config = {}) {
  const edges = exactGraph(vectors, 5);
  return {
    embeddings: {
      vector: (key) => vectors.get(key) || null,
      count: () => vectors.size,
      neighbors: (key, limit) => (edges.get(key) || []).slice(0, limit)
    },
    getTrack: (key) => ({ id: `video${key}`, filePath: `/music/${key}`, duration: 200 }),
    fileExists: () => true,
    random,
    reference: 1,
    config: {
      neighborCount: 5,
      recentWindow: 10,
      minSimilarity: -1,
      duplicateSimilarity: 0.9999,
      temperature: 0.05,
      ...config
    }
  };
}

test('selection excludes recent, queued, missing and unsuitable tracks', () => {
  const vectors = vectorsOf(40);
  const options = library(vectors);
  const direct = options.embeddings.neighbors(1, 5).map((neighbor) => neighbor.id);
  for (let i = 0; i < 50; i++) assert.ok(direct.includes(chooseSimilarTrack(options).key));
  const [recent, queued, missing, long, left] = direct;
  for (let i = 0; i < 50; i++) {
    const { key } = chooseSimilarTrack({
      ...options,
      recent: [recent],
      excluded: [queued],
      fileExists: (file) => file !== `/music/${missing}`,
      getTrack: (id) => ({ ...options.getTrack(id), duration: id === long ? 4000 : 200 })
    });
    // Only one direct neighbor is left, so their neighbors join in.
    assert.ok(key === left || !direct.includes(key));
    assert.notEqual(key, 1);
  }
  assert.equal(chooseSimilarTrack({ ...options, reference: 999 }), null, 'no embedding');
  assert.equal(chooseSimilarTrack({ ...options, fileExists: () => false }), null);
  assert.equal(chooseSimilarTrack(library(vectors, { minSimilarity: 1 })), null, 'threshold');
});

test('another upload of a song that was just played is not chosen', () => {
  const vectors = vectorsOf(12);
  vectors.set(13, vectors.get(1));
  const options = library(vectors);
  assert.equal(options.embeddings.neighbors(1, 1)[0].id, 13);
  for (let i = 0; i < 50; i++) assert.notEqual(chooseSimilarTrack(options).key, 13);
});

test('a long walk never repeats a track within the exclusion window', () => {
  const options = library(vectorsOf(60));
  const played = [1];
  for (let i = 0; i < 300; i++) {
    const next = chooseSimilarTrack({ ...options, reference: played[0], recent: played });
    if (!next) break;
    assert.ok(!played.slice(0, 10).includes(next.key));
    played.unshift(next.key);
  }
  assert.equal(played.length, 301);
  assert.ok(new Set(played).size > 25, `only ${new Set(played).size} different tracks`);
});

test('invalid settings fall back to the defaults', () => {
  const config = readSimilarityConfig({
    SIMILARITY_NEIGHBORS: '2.5',
    AUTOPLAY_TEMPERATURE: '0',
    AUTOPLAY_RECENT_WINDOW: '',
    AUTOPLAY_MIN_SIMILARITY: '0.7',
    MUSIC_SIMILARITY: 'false'
  });
  assert.equal(config.neighborCount, 15);
  assert.equal(config.temperature, 0.05);
  assert.equal(config.recentWindow, 30);
  assert.equal(config.minSimilarity, 0.7);
  assert.equal(config.enabled, false);
});
