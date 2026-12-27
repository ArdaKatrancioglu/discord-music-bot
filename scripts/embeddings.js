// Analyzes the music library and inspects the similarity graph. Safe to run beside the bot.
const os = require('os');
const { ffmpegPath } = require('../src/core/binaries');
const { EssentiaEngine, engineProblem } = require('../src/core/essentiaEngine');
const { resolveIndexPath } = require('../src/core/libraryPaths');
const { readSimilarityConfig } = require('../src/core/similarityConfig');
const { openLibraryDatabase } = require('../src/database/store');
const { TrackAnalyzer } = require('../src/services/trackAnalyzer');

const USAGE = `Usage:
  npm run embeddings:analyze -- [--dry-run] [--force] [--track VIDEO_ID] [--limit N]
  npm run embeddings:status
  npm run embeddings:similar -- VIDEO_ID_OR_TITLE [--limit N]`;
// The bot can already use the tracks analyzed so far.
const GRAPH_INTERVAL = 25;
const MAX_ENGINE_FAILURES = 3;

function parseArguments(argv) {
  const options = { command: argv[0], text: [], limit: null };
  for (let i = 1; i < argv.length; i++) {
    const argument = argv[i];
    if (argument === '--dry-run') options.dryRun = true;
    else if (argument === '--force') options.force = true;
    else if (argument === '--track' && argv[i + 1]) options.track = argv[++i];
    else if (argument === '--limit' && Number.isInteger(Number(argv[i + 1])) && argv[i + 1] > 0)
      options.limit = Number(argv[++i]);
    else if (options.command === 'similar' && !argument.startsWith('--'))
      options.text.push(argument);
    else throw new Error(`Unknown or incomplete option: ${argument}\n${USAGE}`);
  }
  return options;
}

const describe = (track) =>
  `${track.artist ? `${track.artist} - ` : ''}${track.title} [${track.id || 'no video ID'}]`;

function formatDuration(ms) {
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

// Returns { analyzed, failed, current, missing, interrupted }. `signal.stopped` ends the run after
// the current track; everything finished until then is kept.
async function analyzeLibrary(analyzer, { dryRun, force, track, limit } = {}, signal = {}) {
  const entries = analyzer.tracks.entries().filter((entry) => !track || entry.track.id === track);
  if (track && !entries.length) throw new Error(`Track not found: ${track}`);
  const result = { analyzed: 0, failed: 0, current: 0, missing: 0, interrupted: false };
  let pending = [];
  for (const { key } of entries) {
    if (signal.stopped) break;
    const found = await analyzer.inspect(key, { force, readOnly: dryRun });
    if (found.status === 'current') result.current++;
    else if (found.status === 'missing-file') {
      result.missing++;
      console.warn(`[Embeddings] Missing audio file: ${describe(found.track)}`);
    } else if (found.status === 'pending') pending.push({ key, ...found });
  }
  if (limit) pending = pending.slice(0, limit);
  console.log(
    `[Embeddings] ${entries.length} track(s): ${result.current} up to date,` +
      ` ${pending.length} to analyze, ${result.missing} without audio file.`
  );
  if (dryRun) {
    for (const item of pending) console.log(`  ${item.reason.padEnd(13)} ${describe(item.track)}`);
    console.log('[Embeddings] Dry run: nothing was changed.');
    return { ...result, pending: pending.length };
  }

  const startedAt = performance.now();
  let engineFailures = 0;
  for (const [index, { key, track: item }] of pending.entries()) {
    if (signal.stopped) break;
    let outcome;
    try {
      const { status, details } = await analyzer.analyze(key, { force });
      engineFailures = 0;
      if (status === 'analyzed') result.analyzed++;
      outcome =
        status === 'analyzed' ? `${(details.embedding_total_ms / 1000).toFixed(1)}s` : status;
    } catch (error) {
      if (signal.stopped) break;
      result.failed++;
      outcome = `FAILED: ${error.message}`;
      if (error.code === 'ENGINE' && ++engineFailures >= MAX_ENGINE_FAILURES) {
        analyzer.syncGraph();
        throw new Error(`The embedding engine keeps failing, giving up. ${error.message}`, {
          cause: error
        });
      }
    }
    const done = index + 1;
    const elapsed = performance.now() - startedAt;
    const remaining = (elapsed / done) * (pending.length - done);
    console.log(
      `[${done}/${pending.length}] ${describe(item)} · ${outcome} · ok ${result.analyzed},` +
        ` failed ${result.failed} · elapsed ${formatDuration(elapsed)},` +
        ` about ${formatDuration(remaining)} left`
    );
    if (done % GRAPH_INTERVAL === 0) analyzer.syncGraph();
  }
  result.interrupted = Boolean(signal.stopped);
  const graph = analyzer.syncGraph();
  console.log(
    `[Embeddings] ${result.interrupted ? 'Interrupted; run it again to continue' : 'Done'}:` +
      ` ${result.analyzed} analyzed, ${result.failed} failed, ${result.missing} without audio file.` +
      ` Graph: ${graph.tracks} track(s) in ${graph.graph_update_ms.toFixed(0)} ms.`
  );
  return result;
}

async function showStatus(analyzer, config) {
  const counts = { current: 0, pending: 0, 'missing-file': 0 };
  const entries = analyzer.tracks.entries();
  for (const { key } of entries) counts[(await analyzer.inspect(key, { readOnly: true })).status]++;
  const edges = analyzer.embeddings.edges();
  const similarities = [...edges.values()]
    .flatMap((list) => list.map(({ similarity }) => similarity))
    .sort((a, b) => a - b);
  const percentile = (share) =>
    similarities[Math.floor((similarities.length - 1) * share)]?.toFixed(3);
  const weak = [...edges.values()].filter(
    (list) => list.filter(({ similarity }) => similarity >= config.minSimilarity).length < 3
  ).length;

  console.log(`Model:          ${config.model.name} ${config.model.version}`);
  console.log(`Engine:         ${engineProblem(config) || 'installed'}`);
  console.log(`Autoplay:       ${config.enabled ? 'on' : 'off (MUSIC_SIMILARITY=false)'}`);
  console.log(`Tracks:         ${entries.length}`);
  console.log(`  up to date:   ${counts.current}`);
  console.log(`  to analyze:   ${counts.pending}`);
  console.log(`  missing file: ${counts['missing-file']}`);
  console.log(`Graph:          ${edges.size} track(s), ${similarities.length} edge(s)`);
  if (!similarities.length) return;
  console.log(
    `Edge similarity: min ${percentile(0)}, 10% ${percentile(0.1)}, median ${percentile(0.5)},` +
      ` 90% ${percentile(0.9)}, max ${percentile(1)}`
  );
  console.log(
    `Tracks with fewer than 3 neighbors above AUTOPLAY_MIN_SIMILARITY (${config.minSimilarity}): ${weak}`
  );
}

function showSimilar(analyzer, config, text, limit) {
  const wanted = text.toLocaleLowerCase();
  const entries = analyzer.tracks.entries();
  const matches = entries.filter(({ track }) => track.id === text);
  if (!matches.length)
    matches.push(
      ...entries.filter(({ track }) => describe(track).toLocaleLowerCase().includes(wanted))
    );
  if (!matches.length) throw new Error(`Track not found: ${text}`);
  if (matches.length > 1) {
    console.log(`${matches.length} tracks match; use one of these video IDs:`);
    for (const { track } of matches.slice(0, 20)) console.log(`  ${describe(track)}`);
    return;
  }
  const [{ key, track }] = matches;
  const neighbors = analyzer.embeddings.neighbors(key, limit || config.neighborCount);
  if (!neighbors.length) throw new Error(`Not analyzed yet: ${describe(track)}`);
  console.log(`Most similar to ${describe(track)}:`);
  for (const [index, { id, similarity }] of neighbors.entries())
    console.log(
      `${String(index + 1).padStart(3)}. ${similarity.toFixed(4)}  ${describe(analyzer.tracks.findByKey(id))}`
    );
}

async function main(argv) {
  const options = parseArguments(argv);
  if (!['analyze', 'status', 'similar'].includes(options.command)) throw new Error(USAGE);
  if (options.command === 'similar' && !options.text.length) throw new Error(USAGE);
  const config = readSimilarityConfig();
  const writes = options.command === 'analyze' && !options.dryRun;
  if (writes) {
    const problem = engineProblem(config);
    if (problem) throw new Error(`Cannot analyze audio: ${problem}.`);
    try {
      os.setPriority(os.constants.priority.PRIORITY_LOW);
    } catch {
      // Not permitted everywhere.
    }
  }
  const db = openLibraryDatabase(resolveIndexPath(), { readOnly: !writes });
  // The bot can be writing at the same time.
  db.exec('PRAGMA busy_timeout = 15000');
  const engine = new EssentiaEngine(config, { ffmpegPath });
  const analyzer = new TrackAnalyzer({ db, config, engine });
  const signal = { stopped: false };
  const stop = () => {
    if (signal.stopped) process.exit(130);
    signal.stopped = true;
    console.log('\n[Embeddings] Stopping after this track. Press Ctrl+C again to stop now.');
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    if (options.command === 'status') await showStatus(analyzer, config);
    else if (options.command === 'similar')
      showSimilar(analyzer, config, options.text.join(' '), options.limit);
    else {
      const result = await analyzeLibrary(analyzer, options, signal);
      if (result.interrupted) process.exitCode = 130;
    }
  } finally {
    engine.close();
    db.close();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error('[Embeddings]', error.message);
    process.exitCode = 1;
  });
}

module.exports = { analyzeLibrary, parseArguments };
