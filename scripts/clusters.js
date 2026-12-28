// Groups the analyzed songs into clusters for autoplay. Safe to run beside the bot.
const { AnalysisLock } = require('../src/core/analysisLock');
const { fitClusters } = require('../src/core/clustering');
const { resolveIndexPath } = require('../src/core/libraryPaths');
const { readSimilarityConfig } = require('../src/core/similarityConfig');
const { ClusterRepository } = require('../src/database/clusterRepository');
const { EmbeddingRepository } = require('../src/database/embeddingRepository');
const { openLibraryDatabase } = require('../src/database/store');
const { TrackRepository } = require('../src/database/trackRepository');

const USAGE = `Usage:
  npm run clusters:fit
  npm run clusters:status
MUSIC_CLUSTER_COUNT and MUSIC_CLUSTER_SEED configure the fit.`;
const LISTED_TRACKS = 10;

const isUsable = (vector, dimensions) =>
  vector.length === dimensions && vector.every(Number.isFinite);

function printSkipped(skipped) {
  for (const { track, reason } of skipped.slice(0, LISTED_TRACKS))
    console.log(`  ${reason.padEnd(17)} ${track.title} [${track.id || 'no video ID'}]`);
  if (skipped.length > LISTED_TRACKS) console.log(`  and ${skipped.length - LISTED_TRACKS} more`);
}

// Fits all current embeddings and replaces the stored clusters. If anything fails, the previous
// ones stay. The caller holds the AnalysisLock.
function fitLibrary(db, config) {
  const startedAt = performance.now();
  const embeddings = new EmbeddingRepository(db, config.model);
  const vectors = embeddings.vectors();
  const skipped = [];
  for (const { key, track } of new TrackRepository(db).entries()) {
    const vector = vectors.get(key);
    if (vector && isUsable(vector, config.model.dimensions)) continue;
    vectors.delete(key);
    const stored = embeddings.describe(key);
    const reason = vector ? 'invalid embedding' : stored ? 'outdated model' : 'not analyzed';
    skipped.push({ track, reason });
  }
  if (!vectors.size)
    throw new Error('No analyzed songs to cluster. Run npm run embeddings:analyze first.');
  const options = { clusterCount: config.clusterCount, seed: config.clusterSeed };
  const fit = fitClusters(vectors, options);
  new ClusterRepository(db, config.model).replace(fit, options);
  return { ...fit, skipped, tracks: vectors.size, elapsedMs: performance.now() - startedAt };
}

function printFit(result, config) {
  const { sizes, tracks, inertia, iterations, elapsedMs, skipped } = result;
  console.log(`[Clusters] Fitted ${tracks} song(s) into ${sizes.length} cluster(s).`);
  if (sizes.length < config.clusterCount)
    console.log(
      `  Fewer than the ${config.clusterCount} requested: there are not enough different songs.`
    );
  for (const [id, size] of sizes.entries())
    console.log(`  Cluster ${id}: ${size} (${((size / tracks) * 100).toFixed(1)}%)`);
  console.log(`Inertia:    ${inertia.toFixed(4)}`);
  console.log(`Iterations: ${iterations} (best initialization)`);
  console.log(`Elapsed:    ${(elapsedMs / 1000).toFixed(2)}s`);
  console.log(`Skipped:    ${skipped.length}`);
  printSkipped(skipped);
}

function showStatus(db, config) {
  const clusters = new ClusterRepository(db, config.model);
  const fit = clusters.describe();
  const isCurrent = clusters.isCurrentModel(fit);
  console.log(`Clustering:   ${config.clustering ? 'on' : 'off (MUSIC_CLUSTERING=false)'}`);
  console.log(`Bonus:        ${config.clusterBonus} (AUTOPLAY_CLUSTER_BONUS)`);
  console.log(`Configured:   ${config.clusterCount} clusters, seed ${config.clusterSeed}`);
  if (!fit) {
    console.log('Fit:          none. Run npm run clusters:fit.');
    return;
  }
  console.log(
    `Fit:          revision ${fit.revision}, ${fit.fitted_at}, ${fit.track_count} song(s),` +
      ` ${fit.cluster_count} clusters requested, seed ${fit.seed}`
  );
  console.log(`Model:        ${fit.model_name} ${fit.model_version}`);
  console.log(`Inertia:      ${fit.inertia.toFixed(4)} after ${fit.iterations} iterations`);
  if (!isCurrent) {
    console.log('Outdated:     made for another embedding model and not used. Run clusters:fit.');
    return;
  }
  if (fit.cluster_count !== config.clusterCount || fit.seed !== config.clusterSeed)
    console.log('Note:         the settings changed since. Run clusters:fit to apply them.');
  const sizes = new Map();
  const assignments = clusters.assignments();
  for (const id of assignments.values()) sizes.set(id, (sizes.get(id) || 0) + 1);
  for (const [id, size] of [...sizes].sort(([a], [b]) => a - b))
    console.log(`  Cluster ${id}:  ${size}`);
  const analyzed = new EmbeddingRepository(db, config.model).count();
  console.log(`Assigned:     ${assignments.size} of ${analyzed} analyzed song(s)`);
}

async function main([command, ...rest]) {
  if (!['fit', 'status'].includes(command) || rest.length) throw new Error(USAGE);
  const config = readSimilarityConfig();
  const db = openLibraryDatabase(resolveIndexPath(), { readOnly: command === 'status' });
  const lock = new AnalysisLock(resolveIndexPath());
  try {
    db.exec('PRAGMA busy_timeout = 15000');
    if (command === 'status') return showStatus(db, config);
    await lock.acquire({
      onWait: () => console.log('[Clusters] Waiting for an audio analysis to finish…')
    });
    printFit(fitLibrary(db, config), config);
  } finally {
    lock.release();
    db.close();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error('[Clusters]', error.message);
    process.exitCode = 1;
  });
}

module.exports = { fitLibrary };
