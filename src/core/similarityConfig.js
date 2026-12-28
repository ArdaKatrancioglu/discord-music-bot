const path = require('path');

// The version is part of every stored embedding: changing it makes all of them outdated.
const MODEL = Object.freeze({ name: 'discogs-effnet', version: 'bs64-1', dimensions: 1280 });

function readSimilarityConfig(env = process.env) {
  const number = (name, fallback, min, max, integer = false) => {
    const value = env[name]?.trim() ? Number(env[name]) : fallback;
    return value >= min && value <= max && (!integer || Number.isInteger(value)) ? value : fallback;
  };
  return {
    model: MODEL,
    enabled: env.MUSIC_SIMILARITY !== 'false',
    neighborCount: number('SIMILARITY_NEIGHBORS', 15, 1, 200, true),
    recentWindow: number('AUTOPLAY_RECENT_WINDOW', 30, 0, 500, true),
    minSimilarity: number('AUTOPLAY_MIN_SIMILARITY', 0.6, -1, 1),
    duplicateSimilarity: number('AUTOPLAY_DUPLICATE_SIMILARITY', 0.985, 0, 2),
    temperature: number('AUTOPLAY_TEMPERATURE', 0.05, 0.001, 10),
    clustering: env.MUSIC_CLUSTERING !== 'false',
    clusterCount: number('MUSIC_CLUSTER_COUNT', 5, 1, 100, true),
    clusterSeed: number('MUSIC_CLUSTER_SEED', 42, 0, 2 ** 32 - 1, true),
    clusterBonus: number('AUTOPLAY_CLUSTER_BONUS', 0.1, 0, 10),
    // The engine is provisioned by the Dockerfile.
    python: env.EMBEDDING_PYTHON || '/opt/essentia/bin/python',
    modelPath: env.EMBEDDING_MODEL_PATH || '/opt/models/discogs-effnet-bs64-1.pb',
    workerScript: path.join(__dirname, '..', 'workers', 'essentia_worker.py'),
    workers: number('EMBEDDING_WORKERS', 1, 1, 64, true),
    threads: number('EMBEDDING_THREADS', 2, 1, 64, true),
    affinity: env.EMBEDDING_AFFINITY !== 'false',
    trackTimeoutMs: number('EMBEDDING_TIMEOUT_SECONDS', 900, 10, 86400) * 1000
  };
}

module.exports = { MODEL, readSimilarityConfig };
