// Euclidean K-Means on normalized embeddings, with K-Means++ initialization. The same vectors and
// options always give the same result.

const MAX_ITERATIONS = 300;
// K-Means only finds a local optimum, so the best of several attempts is kept.
const INITIALIZATIONS = 30;

// Mulberry32: small and reproducible, which Math.random is not.
function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function squaredDistance(a, b) {
  if (a.length !== b.length) throw new Error('Vectors have different dimensions.');
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const difference = a[i] - b[i];
    sum += difference * difference;
  }
  return sum;
}

// Returns { index, distance } with the squared distance. The first of equally close ones wins.
function nearestCentroid(vector, centroids) {
  let index = -1;
  let distance = Infinity;
  for (let i = 0; i < centroids.length; i++) {
    const candidate = squaredDistance(vector, centroids[i]);
    if (candidate < distance) {
      distance = candidate;
      index = i;
    }
  }
  return { index, distance };
}

// Picks distant vectors as the first centroids. Fewer than `count` when there are not as many
// different vectors.
function initialCentroids(points, count, random) {
  const centroids = [points[Math.floor(random() * points.length)]];
  const distances = points.map((point) => squaredDistance(point, centroids[0]));
  while (centroids.length < count) {
    const total = distances.reduce((sum, distance) => sum + distance, 0);
    if (!(total > 0)) break;
    let roll = random() * total;
    let chosen = -1;
    for (let i = 0; i < points.length; i++) {
      if (!distances[i]) continue;
      chosen = i;
      roll -= distances[i];
      if (roll < 0) break;
    }
    centroids.push(points[chosen]);
    for (let i = 0; i < points.length; i++)
      distances[i] = Math.min(distances[i], squaredDistance(points[i], points[chosen]));
  }
  return centroids.map((centroid) => Float32Array.from(centroid));
}

function meanCentroids(points, labels, distances, previous) {
  const sums = previous.map((centroid) => new Float64Array(centroid.length));
  const sizes = previous.map(() => 0);
  for (let p = 0; p < points.length; p++) {
    const sum = sums[labels[p]];
    const point = points[p];
    sizes[labels[p]]++;
    for (let i = 0; i < point.length; i++) sum[i] += point[i];
  }
  // A cluster that lost all of its tracks restarts at the track that fits worst.
  const farthest = sizes.includes(0)
    ? [...distances.keys()].sort((a, b) => distances[b] - distances[a] || a - b)
    : [];
  return sums.map((sum, c) =>
    sizes[c]
      ? Float32Array.from(sum, (value) => value / sizes[c])
      : points[farthest.shift()].slice()
  );
}

function runKMeans(points, count, random, maxIterations) {
  let centroids = initialCentroids(points, count, random);
  const labels = new Array(points.length).fill(-1);
  const distances = new Float64Array(points.length);
  const assign = () => {
    let changed = false;
    for (let p = 0; p < points.length; p++) {
      const { index, distance } = nearestCentroid(points[p], centroids);
      changed ||= labels[p] !== index;
      labels[p] = index;
      distances[p] = distance;
    }
    return changed;
  };
  let iterations = 0;
  while (assign() && iterations < maxIterations) {
    centroids = meanCentroids(points, labels, distances, centroids);
    iterations++;
  }
  return { centroids, labels, iterations, inertia: distances.reduce((sum, d) => sum + d, 0) };
}

// vectors: Map of track id -> normalized embedding, in a fixed order. Returns { centroids,
// assignments, sizes, inertia, iterations }; assignments maps track ids to positions in centroids.
// The largest cluster comes first, so the numbering does not depend on the initialization.
function fitClusters(
  vectors,
  { clusterCount, seed, initializations = INITIALIZATIONS, maxIterations = MAX_ITERATIONS }
) {
  if (!vectors.size) throw new Error('There are no embeddings to cluster.');
  const ids = [...vectors.keys()];
  const points = [...vectors.values()];
  const random = seededRandom(seed);
  let best = null;
  for (let i = 0; i < initializations; i++) {
    const result = runKMeans(points, Math.min(clusterCount, points.length), random, maxIterations);
    if (!best || result.inertia < best.inertia) best = result;
  }
  if (!Number.isFinite(best.inertia)) throw new Error('The embeddings contain invalid numbers.');

  const sizes = best.centroids.map(() => 0);
  for (const label of best.labels) sizes[label]++;
  const order = [...sizes.keys()]
    .filter((label) => sizes[label])
    .sort((a, b) => sizes[b] - sizes[a] || best.labels.indexOf(a) - best.labels.indexOf(b));
  const position = new Map(order.map((label, i) => [label, i]));
  return {
    centroids: order.map((label) => best.centroids[label]),
    assignments: new Map(ids.map((id, p) => [id, position.get(best.labels[p])])),
    sizes: order.map((label) => sizes[label]),
    inertia: best.inertia,
    iterations: best.iterations
  };
}

module.exports = { fitClusters, nearestCentroid, seededRandom };
