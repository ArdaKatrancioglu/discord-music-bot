const { transaction } = require('./database');
const { deserializeEmbedding, serializeEmbedding } = require('../core/embeddings');
const { planGraphUpdate } = require('../core/similarityGraph');

const MAX_OPTIMISTIC_ATTEMPTS = 3;

// Audio embeddings and the similarity graph, by internal track key.
class EmbeddingRepository {
  constructor(db, model) {
    this.db = db;
    this.model = model;
    const prepare = (sql) => db.prepare(sql);
    const current = 'model_name = :name AND model_version = :version';
    this.statements = {
      describe: prepare(
        `SELECT track_id, dimensions, model_name, model_version, file_sha256, file_size,
                file_mtime_ms, analyzed_at
         FROM track_embeddings WHERE track_id = ?`
      ),
      vector: prepare(
        `SELECT embedding, dimensions FROM track_embeddings WHERE track_id = :key AND ${current}`
      ),
      vectors: prepare(
        `SELECT track_id, embedding, dimensions FROM track_embeddings WHERE ${current}
         ORDER BY track_id`
      ),
      count: prepare(`SELECT count(*) AS count FROM track_embeddings WHERE ${current}`),
      save: prepare(
        `INSERT INTO track_embeddings(track_id, embedding, dimensions, model_name, model_version,
           file_sha256, file_size, file_mtime_ms, analyzed_at)
         VALUES(:key, :embedding, :dimensions, :name, :version, :sha256, :size, :mtimeMs, :at)
         ON CONFLICT(track_id) DO UPDATE SET embedding = excluded.embedding,
           dimensions = excluded.dimensions, model_name = excluded.model_name,
           model_version = excluded.model_version, file_sha256 = excluded.file_sha256,
           file_size = excluded.file_size, file_mtime_ms = excluded.file_mtime_ms,
           analyzed_at = excluded.analyzed_at`
      ),
      touch: prepare(
        'UPDATE track_embeddings SET file_size = ?, file_mtime_ms = ? WHERE track_id = ?'
      ),
      deleteEdgesOf: prepare('DELETE FROM track_neighbors WHERE track_id = ?'),
      deleteEdgesTo: prepare('DELETE FROM track_neighbors WHERE neighbor_id = ?'),
      insertEdge: prepare(
        'INSERT INTO track_neighbors(track_id, neighbor_id, similarity) VALUES(?, ?, ?)'
      ),
      edges: prepare(
        'SELECT * FROM track_neighbors ORDER BY track_id, similarity DESC, neighbor_id'
      ),
      neighbors: prepare(
        `SELECT neighbor_id AS id, similarity FROM track_neighbors WHERE track_id = ?
         ORDER BY similarity DESC, neighbor_id LIMIT ?`
      ),
      revision: prepare('SELECT revision FROM similarity_state'),
      bumpRevision: prepare('UPDATE similarity_state SET revision = revision + 1')
    };
  }

  get modelParameters() {
    return { name: this.model.name, version: this.model.version };
  }

  // How and from which file the stored embedding was made, whatever its model.
  describe(key) {
    return this.statements.describe.get(key) || null;
  }

  isCurrentModel(row) {
    return row.model_name === this.model.name && row.model_version === this.model.version;
  }

  // Null when the track has no embedding of the current model.
  vector(key) {
    const row = this.statements.vector.get({ key, ...this.modelParameters });
    return row ? deserializeEmbedding(row.embedding, row.dimensions) : null;
  }

  vectors() {
    return new Map(
      this.statements.vectors
        .all(this.modelParameters)
        .map((row) => [row.track_id, deserializeEmbedding(row.embedding, row.dimensions)])
    );
  }

  count() {
    return this.statements.count.get(this.modelParameters).count;
  }

  // Stores a normalized embedding. Its old edges go with it, which marks the track as new for
  // the next graph update.
  save(key, vector, { sha256, size, mtimeMs }) {
    if (vector.length !== this.model.dimensions)
      throw new Error(`Expected ${this.model.dimensions} dimensions, received ${vector.length}.`);
    transaction(this.db, () => {
      this.statements.save.run({
        key,
        embedding: serializeEmbedding(vector),
        dimensions: vector.length,
        ...this.modelParameters,
        sha256,
        size,
        mtimeMs,
        at: new Date().toISOString()
      });
      this.statements.deleteEdgesOf.run(key);
      this.statements.deleteEdgesTo.run(key);
      this.statements.bumpRevision.run();
    });
  }

  // The file was written again with the same content.
  touch(key, { size, mtimeMs }) {
    this.statements.touch.run(size, mtimeMs, key);
  }

  neighbors(key, limit) {
    return this.statements.neighbors.all(key, limit).map((row) => ({ ...row }));
  }

  edges() {
    const edges = new Map();
    for (const { track_id: key, neighbor_id: id, similarity } of this.statements.edges.all()) {
      if (!edges.has(key)) edges.set(key, []);
      edges.get(key).push({ id, similarity });
    }
    return edges;
  }

  // Brings the graph up to date with the stored embeddings. The calculation happens outside the
  // write transaction, because the bot waits on its event loop for any other writer.
  syncGraph(neighborCount) {
    const { revision, deleteEdgesOf, insertEdge, bumpRevision } = this.statements;
    const plan = () => {
      const startedAt = performance.now();
      const vectors = this.vectors();
      const changes = planGraphUpdate(vectors, this.edges(), neighborCount);
      return { tracks: vectors.size, changes, computeMs: performance.now() - startedAt };
    };
    const write = (changes) => {
      for (const [key, neighbors] of changes) {
        deleteEdgesOf.run(key);
        for (const { id, similarity } of neighbors) insertEdge.run(key, id, similarity);
      }
      if (changes.size) bumpRevision.run();
    };

    for (let attempt = 1; ; attempt++) {
      const startedAt = performance.now();
      const locked = attempt > MAX_OPTIMISTIC_ATTEMPTS;
      const before = revision.get().revision;
      let result = locked ? null : plan();
      const written =
        (result && !result.changes.size) ||
        transaction(this.db, () => {
          if (locked) result = plan();
          else if (revision.get().revision !== before) return false;
          write(result.changes);
          return true;
        });
      if (!written) continue;
      return {
        tracks: result.tracks,
        updatedTracks: result.changes.size,
        similarity_compute_ms: result.computeMs,
        graph_update_ms: performance.now() - startedAt
      };
    }
  }
}

module.exports = { EmbeddingRepository };
