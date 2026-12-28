const { getTrackByKey, getTrackKey } = require('../core/musicIndex');
const { readSimilarityConfig } = require('../core/similarityConfig');
const { chooseSimilarTrack } = require('../core/similaritySelection');
const { getDatabase } = require('../database/store');
const { EmbeddingRepository } = require('../database/embeddingRepository');
const { ClusterRepository } = require('../database/clusterRepository');
const { scheduleEmbedding } = require('./embeddingService');

let repository;
let clusters;

// Clusters only shift the chances, so autoplay goes on without them when they cannot be read.
function clusterLookup(config) {
  if (!config.clustering) return undefined;
  try {
    clusters ||= new ClusterRepository(getDatabase(), config.model);
    // Read at once: a fit in another process could replace them between two lookups.
    const assignments = clusters.assignments();
    return (key) => assignments.get(key) ?? null;
  } catch (error) {
    console.warn('[Similarity] Clusters are unavailable:', error?.message);
    return undefined;
  }
}

// The next autoplay song for a session as { selected, referenceKey }, or { fallbackReason } when the
// graph has no suitable one.
function findSimilarTrack(session, referenceTrack) {
  const config = readSimilarityConfig();
  if (!config.enabled) return { fallbackReason: 'similarity-disabled' };
  repository ||= new EmbeddingRepository(getDatabase(), config.model);
  const reference = getTrackKey(referenceTrack);
  if (reference === null) return { fallbackReason: 'reference-not-in-library' };
  if (!repository.vector(reference)) {
    // Not analyzed yet, for example because the bot was restarted right after the download.
    scheduleEmbedding(referenceTrack);
    return { fallbackReason: 'reference-not-analyzed', referenceKey: reference };
  }
  const keys = (tracks) =>
    (tracks || [])
      .filter(Boolean)
      .map(getTrackKey)
      .filter((key) => key !== null);
  const selected = chooseSimilarTrack({
    embeddings: repository,
    getTrack: getTrackByKey,
    reference,
    recent: keys(session.playedTracks),
    excluded: keys([session.currentTrack, ...(session.queue || []), ...(session.loopQueue || [])]),
    config,
    clusterOf: clusterLookup(config)
  });
  return {
    selected,
    referenceKey: reference,
    fallbackReason: selected ? null : 'no-eligible-neighbor'
  };
}

module.exports = { findSimilarTrack };
