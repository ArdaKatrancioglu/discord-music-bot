const fs = require('fs');
const { getTrackByKey, getTrackKey } = require('../core/musicIndex');
const { readSimilarityConfig } = require('../core/similarityConfig');
const { cosineSimilarity } = require('../core/embeddings');
const { chooseSimilarTrack, hasSuitableLength } = require('../core/similaritySelection');
const { isSameTrack } = require('../core/trackModel');
const { shuffle } = require('../utils/titleUtils');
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
    excluded: keys([
      session.currentTrack,
      ...(session.queue || []),
      ...(session.loopQueue || []),
      ...(session.unplayableTracks || [])
    ]),
    config,
    clusterOf: clusterLookup(config)
  });
  return {
    selected,
    referenceKey: reference,
    fallbackReason: selected ? null : 'no-eligible-neighbor'
  };
}

// Whether a track is the same recording as one of `others`. Unknown without embeddings.
function duplicateCheck(others, config) {
  const vectorOf = (track) => {
    try {
      repository ||= new EmbeddingRepository(getDatabase(), config.model);
      const key = getTrackKey(track);
      return key === null ? null : repository.vector(key);
    } catch {
      return null;
    }
  };
  const heard = others.map(vectorOf).filter(Boolean);
  return (track) => {
    const vector = heard.length ? vectorOf(track) : null;
    return Boolean(
      vector && heard.some((other) => cosineSimilarity(vector, other) >= config.duplicateSimilarity)
    );
  };
}

// A random song for library mode, or null when none of session.cachePool has a file. The rules of
// the graph about repetitions, duplicates and lengths apply as long as a song satisfies them.
function findRandomTrack(session, referenceTrack) {
  const config = readSimilarityConfig();
  const pool = (session.cachePool || []).filter(
    (track) => track.filePath && fs.existsSync(track.filePath)
  );
  session.cachePool = pool;
  const window = Math.min(config.recentWindow, Math.floor(pool.length / 2));
  const recent = (session.playedTracks || []).slice(0, window);
  if (referenceTrack) recent.push(referenceTrack);
  const isDuplicate = duplicateCheck(recent, config);
  const candidates = shuffle([...pool]);
  return (
    candidates.find(
      (track) =>
        hasSuitableLength(track) &&
        !recent.some((other) => isSameTrack(track, other)) &&
        !isDuplicate(track)
    ) ||
    candidates.find((track) => !referenceTrack || !isSameTrack(track, referenceTrack)) ||
    candidates[0] ||
    null
  );
}

module.exports = { findRandomTrack, findSimilarTrack };
