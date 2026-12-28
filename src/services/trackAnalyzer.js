const fs = require('fs');
const { createHash } = require('crypto');
const { pipeline } = require('stream/promises');
const { normalizeVector } = require('../core/embeddings');
const { EmbeddingRepository } = require('../database/embeddingRepository');
const { ClusterRepository } = require('../database/clusterRepository');
const { TrackRepository } = require('../database/trackRepository');

async function hashFile(file) {
  const hash = createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

function readFileState(file) {
  try {
    const stats = file ? fs.statSync(file) : null;
    return stats?.isFile() ? { size: stats.size, mtimeMs: stats.mtimeMs } : null;
  } catch {
    return null;
  }
}

// Analyzes library tracks and keeps the similarity graph current. Runs outside the bot's process,
// in its background worker and in the command-line tool. Audio files are only ever read.
// `engine` is an EssentiaEngine or an EmbeddingPool. Whatever analyzes in parallel, only this
// process writes to the database, and no transaction is open while it waits for the engine.
class TrackAnalyzer {
  constructor({ db, config, engine }) {
    this.config = config;
    this.engine = engine;
    this.tracks = new TrackRepository(db);
    this.embeddings = new EmbeddingRepository(db, config.model);
    this.clusters = new ClusterRepository(db, config.model);
    this.active = new Map();
  }

  // Whether a track needs an embedding: { status: 'current' | 'pending' | 'missing-file' |
  // 'deleted', reason, track, file }. Only hashes files whose size or time changed.
  async inspect(key, { force = false, readOnly = false } = {}) {
    const track = this.tracks.findByKey(key);
    if (!track) return { status: 'deleted' };
    const file = readFileState(track.filePath);
    if (!file) return { status: 'missing-file', track };
    const pending = (reason) => ({ status: 'pending', reason, track, file });
    const stored = this.embeddings.describe(key);
    if (force) return pending('requested');
    if (!stored) return pending('new');
    if (!this.embeddings.isCurrentModel(stored)) return pending('model-changed');
    if (stored.file_size === file.size && stored.file_mtime_ms === file.mtimeMs)
      return { status: 'current', track };
    file.sha256 = await hashFile(track.filePath);
    if (file.sha256 !== stored.file_sha256) return pending('file-changed');
    if (!readOnly) this.embeddings.touch(key, file);
    return { status: 'current', track };
  }

  // Stores the embedding of one track if it needs one. Does not update the graph.
  // A second request for a track that is being analyzed shares the result.
  analyze(key, options) {
    if (!this.active.has(key)) {
      const analysis = this.analyzeTrack(key, options).finally(() => this.active.delete(key));
      this.active.set(key, analysis);
    }
    return this.active.get(key);
  }

  async analyzeTrack(key, options) {
    const found = await this.inspect(key, options);
    if (found.status !== 'pending') return { status: found.status };
    const { track, file } = found;
    file.sha256 ||= await hashFile(track.filePath);
    const { embedding, details } = await this.engine.embed(track.filePath);
    this.embeddings.save(key, normalizeVector(embedding), file);
    return { status: 'analyzed', details };
  }

  // Completes the graph and the cluster assignments for the embeddings stored so far.
  syncGraph() {
    const graph = this.embeddings.syncGraph(this.config.neighborCount);
    return { ...graph, clusteredTracks: this.assignClusters() };
  }

  // Autoplay works without clusters, so a problem with them is no reason to fail the analysis.
  assignClusters() {
    if (!this.config.clustering) return 0;
    try {
      return this.clusters.assignMissing();
    } catch (error) {
      console.warn('[Clusters] Could not assign new tracks:', error?.message);
      return 0;
    }
  }
}

module.exports = { TrackAnalyzer };
