// Measures the embedding engine and the similarity graph on this machine. The library is only
// read; graph updates are timed on a copy in memory.
const fs = require('fs');
const os = require('os');
const { AnalysisLock } = require('../src/core/analysisLock');
const { ffmpegPath } = require('../src/core/binaries');
const { availableCpus } = require('../src/core/cpuAllocation');
const { EmbeddingPool } = require('../src/core/embeddingPool');
const { normalizeVector } = require('../src/core/embeddings');
const { resolveIndexPath } = require('../src/core/libraryPaths');
const { readSimilarityConfig } = require('../src/core/similarityConfig');
const { chooseSimilarTrack } = require('../src/core/similaritySelection');
const { openDatabase } = require('../src/database/database');
const { EmbeddingRepository } = require('../src/database/embeddingRepository');
const { openLibraryDatabase } = require('../src/database/store');
const { TrackRepository } = require('../src/database/trackRepository');
const { watchStopSignals } = require('./lib/stopSignals');

const USAGE = `Usage: npm run embeddings:benchmark -- [--tracks N] [--configs all|WORKERSxTHREADS,...]
Without --configs it measures EMBEDDING_WORKERS and EMBEDDING_THREADS. --tracks 0 only measures the
graph.`;
const ALL_CONFIGS = '1x2,1x6,2x3,3x2,4x1,5x1,6x1';
const DEFAULT_TRACKS = 24;
// With fewer tracks per worker, a single long recording dominates the result.
const MIN_TRACKS_PER_WORKER = 4;
const FILE = { sha256: 'benchmark', size: 0, mtimeMs: 0 };
const SYNTHETIC_TRACKS = 670;
const SELECTIONS = 200;

const print = (label, value) => console.log(`${label.padEnd(36)} ${value}`);
const sum = (values) => values.reduce((total, value) => total + value, 0);
const average = (values) => sum(values) / values.length;
const ms = (value) => `${value.toFixed(1)} ms`;
const seconds = (value) => `${(value / 1000).toFixed(1)} s`;

function parseArguments(argv, config) {
  const options = { tracks: DEFAULT_TRACKS, configs: `${config.workers}x${config.threads}` };
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === '--tracks' && /^\d+$/.test(argv[i + 1])) options.tracks = Number(argv[i + 1]);
    else if (argv[i] === '--configs' && argv[i + 1])
      options.configs = argv[i + 1] === 'all' ? ALL_CONFIGS : argv[i + 1];
    else throw new Error(`Unknown or incomplete option: ${argv[i]}\n${USAGE}`);
  }
  options.configs = options.configs.split(',').map((text) => {
    const match = /^([1-9]\d?)x([1-9]\d?)$/.exec(text);
    if (!match) throw new Error(`Not a combination of workers and threads: ${text}\n${USAGE}`);
    return { workers: Number(match[1]), threads: Number(match[2]) };
  });
  return options;
}

// Different files, spread over the library, which is ordered by when songs were added.
function selectFiles(db, count) {
  const available = [
    ...new Set(new TrackRepository(db).list().map((track) => track.filePath))
  ].filter((file) => file && fs.existsSync(file));
  const size = Math.min(count, available.length);
  const files = Array.from(
    { length: size },
    (_, i) => available[Math.floor((i * available.length) / size)]
  );
  return { files, total: available.length };
}

// Analyzes all files with one pool, exactly like embeddings:analyze but without storing anything.
async function measurePool(pool, files) {
  const startedAt = performance.now();
  const engines = await pool.start();
  const startupMs = performance.now() - startedAt;

  const perWorker = engines.map(() => ({ tracks: 0, busyMs: 0, peakMb: 0 }));
  const latencies = [];
  let audioSeconds = 0;
  let failed = 0;
  const analysisStartedAt = performance.now();
  await Promise.all(
    files.map(async (file) => {
      try {
        const { details, worker } = await pool.embed(file);
        latencies.push(details.embedding_total_ms);
        audioSeconds += details.audio_seconds;
        perWorker[worker].tracks++;
        perWorker[worker].busyMs += details.embedding_total_ms;
        perWorker[worker].peakMb = Math.max(perWorker[worker].peakMb, details.peak_memory_mb || 0);
      } catch (error) {
        if (error.fatal || pool.closed) throw error;
        failed++;
        console.warn(`  failed: ${error.message}`);
      }
    })
  );
  const analysisMs = performance.now() - analysisStartedAt;
  if (!latencies.length) throw new Error('None of the files could be analyzed.');
  latencies.sort((a, b) => a - b);
  return {
    cpus: engines.map((engine) => engine.cpus?.join('+') || 'any').join(' '),
    loadMs: average(engines.map((engine) => engine.loadMs)),
    startupMs,
    analysisMs,
    failed,
    audioSeconds,
    throughput: latencies.length / (analysisMs / 1000),
    // Leaves out that workers have nothing left to do at the end, which hardly matters in a whole
    // library but does in a small sample.
    steady: sum(perWorker.map(({ tracks, busyMs }) => (tracks ? tracks / (busyMs / 1000) : 0))),
    averageMs: average(latencies),
    p95Ms: latencies[Math.ceil(latencies.length * 0.95) - 1],
    engineMb: sum(perWorker.map(({ peakMb }) => peakMb)),
    nodeMb: process.memoryUsage().rss / 1024 / 1024
  };
}

function printPoolResult(result, total) {
  print('CPUs of each worker', result.cpus);
  print('Startup, all models loaded', `${seconds(result.startupMs)} (measured)`);
  print('embedding_model_load_ms', `${ms(result.loadMs)} (measured average per worker)`);
  print('Analysis without startup', `${seconds(result.analysisMs)} (measured)`);
  print('Total wall time', `${seconds(result.wallMs)} (measured, including shutdown)`);
  print('Throughput of this sample', `${result.throughput.toFixed(3)} tracks/s (measured)`);
  print('Throughput, all workers busy', `${result.steady.toFixed(3)} tracks/s (measured)`);
  print(
    'Audio analyzed per second',
    `${(result.audioSeconds / (result.analysisMs / 1000)).toFixed(0)} s (measured)`
  );
  print(
    'Latency per track',
    `${seconds(result.averageMs)} average, ${seconds(result.p95Ms)} P95 (measured)`
  );
  if (result.engineMb)
    print(
      'Peak memory',
      `${(result.engineMb + result.nodeMb).toFixed(0)} MB (sum of the peaks of all workers and` +
        ' Node, without FFmpeg)'
    );
  if (result.failed) print('Failed tracks', result.failed);
  print(`Whole library (${total} tracks)`, `${result.estimateMinutes.toFixed(1)} min (ESTIMATE)`);
}

async function benchmarkPools(options, config, files, total, signal) {
  const available = availableCpus();
  const results = [];
  for (const { workers, threads } of options.configs) {
    if (signal.stopped) return;
    const name = `${workers} x ${threads}`;
    console.log(
      `\n${name}: ${workers} worker(s) with ${threads} thread(s), ${files.length} tracks`
    );
    if (workers * threads > available.capacity) {
      console.log(`Skipped: only ${available.capacity} CPU(s) available.`);
      continue;
    }
    if (files.length < workers * MIN_TRACKS_PER_WORKER)
      console.log(`Imprecise: use at least ${workers * MIN_TRACKS_PER_WORKER} tracks.`);
    const pool = new EmbeddingPool({ ...config, workers, threads }, { ffmpegPath, available });
    signal.pool = pool;
    const startedAt = performance.now();
    let result;
    try {
      result = await measurePool(pool, files);
    } finally {
      await pool.close();
    }
    result.wallMs = performance.now() - startedAt;
    result.estimateMinutes = (result.startupMs / 1000 + total / result.steady) / 60;
    printPoolResult(result, total);
    results.push({ name, ...result });
  }
  if (results.length < 2) return;
  console.log(
    '\nWorkers x threads   tracks/s   latency   startup   peak memory   library (ESTIMATE)'
  );
  for (const result of results)
    console.log(
      result.name.padEnd(17) +
        result.steady.toFixed(3).padStart(11) +
        seconds(result.averageMs).padStart(10) +
        seconds(result.startupMs).padStart(10) +
        `${(result.engineMb + result.nodeMb).toFixed(0)} MB`.padStart(14) +
        `${result.estimateMinutes.toFixed(1)} min`.padStart(21)
    );
}

function randomVector(dimensions) {
  return normalizeVector(Array.from({ length: dimensions }, () => Math.random()));
}

function benchmarkGraph(stored, config) {
  let vectors = [...stored.vectors().values()];
  const synthetic = vectors.length < 2;
  if (synthetic)
    vectors = Array.from({ length: SYNTHETIC_TRACKS }, () => randomVector(config.model.dimensions));
  const source = synthetic ? 'random vectors' : 'library embeddings';
  console.log(`\nGraph of ${vectors.length} tracks (${source}), ${config.neighborCount} neighbors`);

  const db = openDatabase(':memory:');
  try {
    const embeddings = new EmbeddingRepository(db, config.model);
    const insert = db.prepare(
      'INSERT INTO tracks(video_title, title, title_san, file_path) VALUES(?, ?, ?, ?)'
    );
    const keys = vectors.map((vector, i) => {
      const key = Number(insert.run(`t${i}`, `t${i}`, `t${i}`, `t${i}`).lastInsertRowid);
      embeddings.save(key, vector, FILE);
      return key;
    });
    const full = embeddings.syncGraph(config.neighborCount);
    print('Full graph: similarity_compute_ms', `${ms(full.similarity_compute_ms)} (measured)`);
    print('Full graph: graph_update_ms', `${ms(full.graph_update_ms)} (measured)`);

    const updates = keys.slice(0, 10).map((key, i) => {
      embeddings.save(key, vectors[i], FILE);
      return embeddings.syncGraph(config.neighborCount);
    });
    keys.slice(0, 25).forEach((key, i) => embeddings.save(key, vectors[i], FILE));
    print(
      'Batch of 25 tracks: graph_update_ms',
      `${ms(embeddings.syncGraph(config.neighborCount).graph_update_ms)} (measured)`
    );
    print(
      'One changed track: graph_update_ms',
      `${ms(average(updates.map((update) => update.graph_update_ms)))} (measured average)`
    );

    const times = [];
    let recent = [];
    let reference = keys[0];
    for (let i = 0; i < SELECTIONS; i++) {
      const startedAt = performance.now();
      const next = chooseSimilarTrack({
        embeddings,
        getTrack: () => ({ id: 'benchmark', filePath: 'benchmark' }),
        reference,
        recent,
        // Checking the threshold costs the same whether or not a candidate passes.
        config: { ...config, minSimilarity: -1 },
        fileExists: () => true
      });
      times.push(performance.now() - startedAt);
      recent = [reference, ...recent];
      reference = next?.key ?? keys[i % keys.length];
    }
    times.sort((a, b) => a - b);
    print(
      'autoplay_selection_ms',
      `${ms(average(times))} average, ${ms(times[Math.floor(SELECTIONS * 0.95)])} P95 (measured)`
    );
  } finally {
    db.close();
  }
}

async function main(argv) {
  const config = readSimilarityConfig();
  const options = parseArguments(argv, config);
  const lock = new AnalysisLock(resolveIndexPath());
  const signal = watchStopSignals({
    immediate: true,
    cancel: () => signal.pool?.close(),
    onStop: () => console.log('\n[Benchmark] Stopping.')
  });
  const db = openLibraryDatabase(resolveIndexPath(), { readOnly: true });
  try {
    // The same priority as embeddings:analyze.
    os.setPriority(os.constants.priority.PRIORITY_LOW);
  } catch {
    // Not permitted everywhere.
  }
  try {
    // Another analysis would compete for the same CPUs.
    await lock.acquire({
      isCancelled: () => signal.stopped,
      onWait: () => console.log('[Benchmark] Waiting for another analysis to finish…')
    });
    if (options.tracks) {
      const { files, total } = selectFiles(db, options.tracks);
      if (!files.length) console.log('No audio files available; the engine was not measured.');
      else {
        // Otherwise only the first combination would have to wait for the disk.
        for (const file of files) if (!signal.stopped) await fs.promises.readFile(file);
        await benchmarkPools(options, config, files, total, signal);
      }
    }
    if (!signal.stopped) benchmarkGraph(new EmbeddingRepository(db, config.model), config);
  } catch (error) {
    if (!signal.stopped) throw error;
  } finally {
    await signal.pool?.close();
    lock.release();
    db.close();
    signal.dispose();
    if (signal.stopped) process.exitCode = signal.exitCode;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error('[Benchmark]', error.message);
    process.exitCode = 1;
  });
}

module.exports = { parseArguments };
