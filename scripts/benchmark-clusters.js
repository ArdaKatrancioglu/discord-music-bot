// Compares autoplay with different cluster bonuses by simulating listening sessions on the stored
// graph. Only reads the library; no song is played and no history is changed.
const fs = require('fs');
const { seededRandom } = require('../src/core/clustering');
const { resolveIndexPath } = require('../src/core/libraryPaths');
const { readSimilarityConfig } = require('../src/core/similarityConfig');
const { chooseSimilarTrack } = require('../src/core/similaritySelection');
const { ClusterRepository } = require('../src/database/clusterRepository');
const { EmbeddingRepository } = require('../src/database/embeddingRepository');
const { openLibraryDatabase } = require('../src/database/store');
const { TrackRepository } = require('../src/database/trackRepository');

const BONUSES = [0, 0.05, 0.1, 0.15, 0.2];
const LATENCY_SAMPLES = 200;
const USAGE = 'Usage: npm run clusters:benchmark -- [--walks N] [--steps N] [--seed N]';

function parseArguments(argv) {
  const options = { walks: 200, steps: 50, seed: 1 };
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i].replace(/^--/, '');
    const value = Number(argv[i + 1]);
    const lowest = name === 'seed' ? 0 : 1;
    if (!argv[i].startsWith('--') || !Object.hasOwn(options, name))
      throw new Error(`Unknown option: ${argv[i]}\n${USAGE}`);
    if (!argv[i + 1]?.trim() || !Number.isInteger(value) || value < lowest)
      throw new Error(`Invalid value for ${argv[i]}\n${USAGE}`);
    options[name] = value;
  }
  return options;
}

const average = (values) =>
  values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : NaN;

function percentile(values, share) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) * share)] : NaN;
}

// Everything the selection reads, in memory, so that many sessions can be simulated.
function readLibrary(db, config, fileExists = fs.existsSync) {
  const embeddings = new EmbeddingRepository(db, config.model);
  const vectors = embeddings.vectors();
  const edges = embeddings.edges();
  const tracks = new Map(new TrackRepository(db).entries().map(({ key, track }) => [key, track]));
  const files = new Map();
  return {
    embeddings: {
      vector: (key) => vectors.get(key) || null,
      count: () => vectors.size,
      neighbors: (key, limit) => (edges.get(key) || []).slice(0, limit)
    },
    keys: [...vectors.keys()],
    assignments: new ClusterRepository(db, config.model).assignments(),
    getTrack: (key) => tracks.get(key) || null,
    fileExists(file) {
      if (!files.has(file)) files.set(file, fileExists(file));
      return files.get(file);
    }
  };
}

// Every bonus gets the same first songs and random numbers, so differences come from the bonus.
function simulate(library, config, { walks, steps, seed }) {
  const { embeddings, keys, assignments, fileExists } = library;
  const plays = new Map();
  const similarities = [];
  const perWalk = [];
  let same = 0;
  let cross = 0;
  let fallbacks = 0;
  let checked = 0;
  let suitable = 0;
  const getTrack = (key) => {
    checked++;
    return library.getTrack(key);
  };
  for (let walk = 0; walk < walks; walk++) {
    const random = seededRandom(seed + walk);
    const anySong = () => keys[Math.floor(random() * keys.length)];
    const heard = [anySong()];
    for (let step = 0; step < steps; step++) {
      const next = chooseSimilarTrack({
        embeddings,
        getTrack,
        fileExists,
        reference: heard[0],
        recent: heard,
        config,
        clusterOf: (key) => assignments.get(key) ?? null,
        random
      });
      if (!next) {
        // The bot searches on YouTube here. The simulation goes on with any song of the library.
        fallbacks++;
        heard.unshift(anySong());
        continue;
      }
      suitable += next.candidateCount;
      similarities.push(next.similarity);
      if (next.cluster !== null && next.referenceCluster !== null) {
        if (next.sameCluster) same++;
        else cross++;
      }
      heard.unshift(next.key);
    }
    for (const key of heard) plays.set(key, (plays.get(key) || 0) + 1);
    const unique = new Set(heard);
    perWalk.push({
      unique: unique.size,
      repeated: 1 - unique.size / heard.length,
      clusters: new Set(
        [...unique].map((key) => assignments.get(key)).filter((c) => c !== undefined)
      ).size
    });
  }
  return {
    similarity: average(similarities),
    sameCluster: same / (same + cross),
    crossCluster: cross / (same + cross),
    uniqueTracks: plays.size,
    uniquePerWalk: average(perWalk.map(({ unique }) => unique)),
    repeated: average(perWalk.map(({ repeated }) => repeated)),
    mostPlayed: Math.max(...plays.values()) / (walks * (steps + 1)),
    clustersPerWalk: average(perWalk.map(({ clusters }) => clusters)),
    fallback: fallbacks / (walks * steps),
    unavailable: checked ? 1 - suitable / checked : 0
  };
}

// The real selection, reading from the database, with a full window of recent songs.
function measureLatency(db, config, keys, seed) {
  const embeddings = new EmbeddingRepository(db, config.model);
  const clusters = new ClusterRepository(db, config.model);
  const tracks = new TrackRepository(db);
  const random = seededRandom(seed);
  const anySong = () => keys[Math.floor(random() * keys.length)];
  const durations = [];
  // The first selections warm up the caches and are not counted.
  for (let i = -20; i < LATENCY_SAMPLES; i++) {
    const reference = anySong();
    const recent = Array.from({ length: config.recentWindow }, anySong);
    const startedAt = performance.now();
    const assignments = config.clustering ? clusters.assignments() : new Map();
    chooseSimilarTrack({
      embeddings,
      getTrack: (key) => tracks.findByKey(key),
      reference,
      recent,
      config,
      clusterOf: (key) => assignments.get(key) ?? null,
      random
    });
    if (i >= 0) durations.push(performance.now() - startedAt);
  }
  return { median: percentile(durations, 0.5), p95: percentile(durations, 0.95) };
}

function printTable(rows) {
  const percent = (value) => (Number.isNaN(value) ? '-' : `${(value * 100).toFixed(2)}%`);
  const lines = [
    ['Average cosine similarity', (r) => r.similarity.toFixed(4)],
    ['Same-cluster selections', (r) => percent(r.sameCluster)],
    ['Cross-cluster transitions', (r) => percent(r.crossCluster)],
    ['Unique songs, all sessions', (r) => String(r.uniqueTracks)],
    ['Unique songs per session', (r) => r.uniquePerWalk.toFixed(2)],
    ['Repeated plays in a session', (r) => percent(r.repeated)],
    ['Share of the most played song', (r) => percent(r.mostPlayed)],
    ['Clusters per session', (r) => r.clustersPerWalk.toFixed(2)],
    ['Fallbacks to the search', (r) => percent(r.fallback)],
    ['Unavailable candidates', (r) => percent(r.unavailable)],
    ['Selection latency, median', (r) => `${r.latency.median.toFixed(2)} ms`],
    ['Selection latency, 95%', (r) => `${r.latency.p95.toFixed(2)} ms`]
  ];
  console.log(`${'Cluster bonus'.padEnd(30)}${rows.map((r) => r.name.padStart(11)).join('')}`);
  for (const [label, format] of lines)
    console.log(`${label.padEnd(30)}${rows.map((r) => format(r).padStart(11)).join('')}`);
}

function main(argv) {
  const options = parseArguments(argv);
  const config = readSimilarityConfig();
  const db = openLibraryDatabase(resolveIndexPath(), { readOnly: true });
  try {
    const library = readLibrary(db, config);
    const { keys, assignments } = library;
    if (!keys.length) throw new Error('No analyzed songs. Run npm run embeddings:analyze first.');
    if (!assignments.size) throw new Error('No current clusters. Run npm run clusters:fit first.');
    console.log(
      `[Clusters] ${keys.length} analyzed song(s), ${assignments.size} in clusters.` +
        ` ${options.walks} sessions of ${options.steps} selections per bonus, seed ${options.seed},` +
        ` minimum similarity ${config.minSimilarity}.\n`
    );
    const rows = BONUSES.map((clusterBonus) => {
      const settings = { ...config, clusterBonus };
      return {
        name: clusterBonus.toFixed(2),
        ...simulate(library, settings, options),
        latency: measureLatency(db, settings, keys, options.seed)
      };
    });
    const existing = measureLatency(db, { ...config, clustering: false }, keys, options.seed);
    printTable(rows);
    console.log(
      '\nBonus 0.00 selects exactly as autoplay without clusters, which takes' +
        ` ${existing.median.toFixed(2)} ms (median).` +
        '\nUnavailable candidates have no audio file or an unsuitable length.' +
        '\nThe numbers show what the bonus changes, not whether the music fits better.'
    );
  } finally {
    db.close();
  }
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error('[Clusters]', error.message);
    process.exitCode = 1;
  }
}

module.exports = { parseArguments, readLibrary, simulate };
