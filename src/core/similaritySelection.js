const fs = require('fs');
const { cosineSimilarity } = require('./embeddings');

// With fewer direct neighbors left, their neighbors are considered as well.
const MIN_CANDIDATES = 3;
// The limits autoplay already has for songs it finds on YouTube.
const MIN_DURATION_SECONDS = 60;
const MAX_DURATION_SECONDS = 600;

// Chooses in proportion to exp(similarity / temperature): the lower the temperature, the more the
// closest tracks are preferred. `clusterBonus` raises the weight of candidates with `sameCluster`.
function sampleBySimilarity(candidates, temperature, random = Math.random, clusterBonus = 0) {
  if (!candidates.length) return null;
  const highest = Math.max(...candidates.map((candidate) => candidate.similarity));
  const baseWeights = candidates.map(({ similarity }) =>
    Math.exp((similarity - highest) / temperature)
  );
  const weights = baseWeights.map((weight, i) =>
    candidates[i].sameCluster ? weight * (1 + clusterBonus) : weight
  );
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let roll = random() * total;
  let index = 0;
  while (index < candidates.length - 1 && (roll -= weights[index]) >= 0) index++;
  return {
    ...candidates[index],
    baseWeight: baseWeights[index],
    adjustedWeight: weights[index],
    selectionWeight: weights[index] / total
  };
}

function hasSuitableLength({ duration }) {
  return !duration || (duration >= MIN_DURATION_SECONDS && duration <= MAX_DURATION_SECONDS);
}

function isPlayable(track, fileExists) {
  if (!track?.id || !track.filePath) return false;
  return hasSuitableLength(track) && fileExists(track.filePath);
}

// Walks one step through the graph. All tracks are given as internal keys; `recent` is ordered
// from the last played one. `clusterOf` returns the cluster of a key, or null when it has none; it
// only affects the chances of the candidates that passed all other checks.
// Returns null, or { key, track, similarity, cluster, referenceCluster, sameCluster, baseWeight,
// adjustedWeight, selectionWeight, candidateCount }, where selectionWeight is the final chance.
function chooseSimilarTrack({
  embeddings,
  getTrack,
  reference,
  recent = [],
  excluded = [],
  config,
  clusterOf = () => null,
  random,
  fileExists = fs.existsSync
}) {
  const origin = embeddings.vector(reference);
  if (!origin) return null;
  // A window as large as a small library would leave nothing to play.
  const window = Math.min(config.recentWindow, Math.floor(embeddings.count() / 2));
  const recentKeys = recent.slice(0, window);
  const blocked = new Set([reference, ...recentKeys, ...excluded]);
  // The same recording can be in the library twice, as different uploads.
  const heard = [origin, ...recentKeys.map((key) => embeddings.vector(key)).filter(Boolean)];

  const checked = new Set();
  const candidates = [];
  const consider = (key) => {
    if (blocked.has(key) || checked.has(key)) return;
    checked.add(key);
    const vector = embeddings.vector(key);
    if (!vector) return;
    const similarity = cosineSimilarity(origin, vector);
    if (similarity < config.minSimilarity) return;
    if (heard.some((other) => cosineSimilarity(vector, other) >= config.duplicateSimilarity))
      return;
    const track = getTrack(key);
    if (isPlayable(track, fileExists)) candidates.push({ key, track, similarity });
  };

  const neighbors = embeddings.neighbors(reference, config.neighborCount);
  for (const { id } of neighbors) consider(id);
  if (candidates.length < MIN_CANDIDATES) {
    for (const { id } of neighbors)
      for (const next of embeddings.neighbors(id, config.neighborCount)) consider(next.id);
  }
  if (!candidates.length) return null;
  const referenceCluster = clusterOf(reference);
  for (const candidate of candidates) {
    candidate.cluster = clusterOf(candidate.key);
    candidate.sameCluster = referenceCluster !== null && candidate.cluster === referenceCluster;
  }
  return {
    ...sampleBySimilarity(candidates, config.temperature, random, config.clusterBonus),
    referenceCluster,
    candidateCount: candidates.length
  };
}

module.exports = { chooseSimilarTrack, hasSuitableLength, sampleBySimilarity };
