// Measures the embedding engine and the similarity graph on this machine. The library is only
// read; graph updates are timed on a copy in memory. Usage: -- [--tracks N]
const { ffmpegPath } = require('../src/core/binaries');
const { normalizeVector } = require('../src/core/embeddings');
const { EssentiaEngine } = require('../src/core/essentiaEngine');
const { resolveIndexPath } = require('../src/core/libraryPaths');
const { readSimilarityConfig } = require('../src/core/similarityConfig');
const { chooseSimilarTrack } = require('../src/core/similaritySelection');
const { openDatabase } = require('../src/database/database');
const { EmbeddingRepository } = require('../src/database/embeddingRepository');
const { openLibraryDatabase } = require('../src/database/store');
const { TrackAnalyzer } = require('../src/services/trackAnalyzer');

const FILE = { sha256: 'benchmark', size: 0, mtimeMs: 0 };
const SYNTHETIC_TRACKS = 670;
const SELECTIONS = 200;

const print = (label, value) => console.log(`${label.padEnd(36)} ${value}`);
const average = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
const ms = (value) => `${value.toFixed(1)} ms`;

async function benchmarkEngine(analyzer, count) {
  const entries = analyzer.tracks.entries();
  const available = [];
  for (const { key, track } of entries)
    if ((await analyzer.inspect(key, { force: true })).status === 'pending') available.push(track);
  if (!available.length) {
    console.log('No audio files available; the engine was not measured.');
    return;
  }
  // Spread over the library, which is ordered by when songs were added.
  const size = Math.min(count, available.length);
  const sample = Array.from(
    { length: size },
    (_, i) => available[Math.floor((i * available.length) / size)]
  );
  const results = [];
  for (const track of sample) {
    try {
      const { details } = await analyzer.engine.embed(track.filePath);
      results.push(details);
      print(
        `  ${track.id || track.title}`,
        `${details.audio_seconds.toFixed(0)} s audio, ${ms(details.embedding_total_ms)}`
      );
    } catch (error) {
      if (error.code === 'ENGINE') throw error;
      print(`  ${track.id || track.title}`, `failed: ${error.message}`);
    }
  }
  if (!results.length) return;
  const of = (name) => average(results.map((details) => details[name]));
  const loadMs = results.find(
    (details) => details.embedding_model_load_ms
  )?.embedding_model_load_ms;
  if (loadMs) print('embedding_model_load_ms', `${ms(loadMs)} (measured)`);
  print(
    'audio_decode_ms',
    `${ms(of('audio_decode_ms'))} (measured average, ${results.length} tracks)`
  );
  print('embedding_inference_ms', `${ms(of('embedding_inference_ms'))} (measured average)`);
  print('embedding_total_ms', `${ms(of('embedding_total_ms'))} (measured average)`);
  if (results.at(-1).peak_memory_mb)
    print('Peak memory of the engine', `${results.at(-1).peak_memory_mb.toFixed(0)} MB (measured)`);
  const minutes = (of('embedding_total_ms') * available.length) / 60000;
  print(
    `Whole library (${available.length} tracks)`,
    `${minutes.toFixed(1)} min (ESTIMATE from average)`
  );
}

function randomVector(dimensions) {
  return normalizeVector(Array.from({ length: dimensions }, () => Math.random()));
}

function benchmarkGraph(analyzer, config) {
  let vectors = [...analyzer.embeddings.vectors().values()];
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
  const position = argv.indexOf('--tracks');
  const count = position < 0 ? 5 : Number(argv[position + 1]);
  if (!Number.isInteger(count) || count < 0) throw new Error('--tracks needs a whole number.');
  const config = readSimilarityConfig();
  const db = openLibraryDatabase(resolveIndexPath(), { readOnly: true });
  const engine = new EssentiaEngine(config, { ffmpegPath });
  const analyzer = new TrackAnalyzer({ db, config, engine });
  try {
    if (count) {
      console.log(`Engine with ${config.threads} thread(s)`);
      try {
        await benchmarkEngine(analyzer, count);
      } catch (error) {
        console.error(`The engine was not measured: ${error.message}`);
        process.exitCode = 1;
      }
    }
    benchmarkGraph(analyzer, config);
  } finally {
    engine.close();
    db.close();
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error('[Benchmark]', error.message);
  process.exitCode = 1;
});
