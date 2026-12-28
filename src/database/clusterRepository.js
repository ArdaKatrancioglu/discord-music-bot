const { transaction } = require('./database');
const { nearestCentroid } = require('../core/clustering');
const { deserializeEmbedding, serializeEmbedding } = require('../core/embeddings');

// The fitted K-Means clusters and the cluster of each track, by internal track key. A fit made
// from another embedding model is treated as if there was none. Only the process that holds the
// AnalysisLock writes here, so embeddings cannot change between reading them and storing clusters.
class ClusterRepository {
  constructor(db, model) {
    this.db = db;
    this.model = model;
    const prepare = (sql) => db.prepare(sql);
    const current = 'model_name = :name AND model_version = :version';
    // Nothing is inserted for a track that the bot deleted meanwhile.
    const assignment = `INSERT INTO track_clusters(track_id, cluster_id)
       SELECT track_id, :cluster FROM track_embeddings WHERE track_id = :key AND ${current}`;
    this.statements = {
      fit: prepare('SELECT * FROM cluster_fit'),
      centroids: prepare('SELECT id, centroid, dimensions FROM clusters ORDER BY id'),
      assignments: prepare(
        `SELECT track_id, cluster_id FROM track_clusters
         WHERE EXISTS (SELECT 1 FROM cluster_fit WHERE ${current})`
      ),
      unassigned: prepare(
        `SELECT track_id, embedding, dimensions FROM track_embeddings
         WHERE ${current} AND track_id NOT IN (SELECT track_id FROM track_clusters)`
      ),
      deleteClusters: prepare('DELETE FROM clusters'),
      insertCluster: prepare('INSERT INTO clusters(id, centroid, dimensions) VALUES(?, ?, ?)'),
      assign: prepare(assignment),
      saveFit: prepare(
        `INSERT INTO cluster_fit(id, revision, cluster_count, seed, model_name, model_version,
           track_count, inertia, iterations, fitted_at)
         VALUES(1, 1, :count, :seed, :name, :version, :tracks, :inertia, :iterations, :at)
         ON CONFLICT(id) DO UPDATE SET revision = revision + 1,
           cluster_count = excluded.cluster_count, seed = excluded.seed,
           model_name = excluded.model_name, model_version = excluded.model_version,
           track_count = excluded.track_count, inertia = excluded.inertia,
           iterations = excluded.iterations, fitted_at = excluded.fitted_at`
      )
    };
  }

  get modelParameters() {
    return { name: this.model.name, version: this.model.version };
  }

  // The last fit, whatever its model, or null.
  describe() {
    return this.statements.fit.get() || null;
  }

  isCurrentModel(fit) {
    return fit?.model_name === this.model.name && fit?.model_version === this.model.version;
  }

  // Map of track key -> cluster ID, without the tracks that have none.
  assignments() {
    return new Map(
      this.statements.assignments
        .all(this.modelParameters)
        .map((row) => [row.track_id, row.cluster_id])
    );
  }

  // Replaces the previous clusters completely, or not at all.
  replace({ centroids, assignments, inertia, iterations }, { clusterCount, seed }) {
    const { deleteClusters, insertCluster, assign, saveFit } = this.statements;
    transaction(this.db, () => {
      // The assignments go with their clusters.
      deleteClusters.run();
      for (const [id, centroid] of centroids.entries())
        insertCluster.run(id, serializeEmbedding(centroid), centroid.length);
      for (const [key, cluster] of assignments)
        assign.run({ key, cluster, ...this.modelParameters });
      saveFit.run({
        count: clusterCount,
        seed,
        ...this.modelParameters,
        tracks: assignments.size,
        inertia,
        iterations,
        at: new Date().toISOString()
      });
    });
  }

  // Assigns new and changed tracks to the nearest existing centroid and returns how many.
  assignMissing() {
    if (!this.isCurrentModel(this.describe())) return 0;
    const missing = this.statements.unassigned.all(this.modelParameters);
    if (!missing.length) return 0;
    const clusters = this.statements.centroids.all().map(({ id, centroid, dimensions }) => ({
      id,
      centroid: deserializeEmbedding(centroid, dimensions)
    }));
    if (!clusters.length) return 0;
    const centroids = clusters.map(({ centroid }) => centroid);
    const nearest = missing.map((row) => {
      const vector = deserializeEmbedding(row.embedding, row.dimensions);
      return { key: row.track_id, cluster: clusters[nearestCentroid(vector, centroids).index].id };
    });
    transaction(this.db, () => {
      for (const { key, cluster } of nearest)
        this.statements.assign.run({ key, cluster, ...this.modelParameters });
    });
    return nearest.length;
  }
}

module.exports = { ClusterRepository };
