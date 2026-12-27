// Background process of the bot for audio analysis. Decoding, inference, hashing, and calculating
// and writing the similarity graph all happen here, never on the event loop that sends audio.
const os = require('os');
const { AnalysisLock } = require('../core/analysisLock');
const { ffmpegPath } = require('../core/binaries');
const { EmbeddingPool } = require('../core/embeddingPool');
const { resolveIndexPath } = require('../core/libraryPaths');
const { readSimilarityConfig } = require('../core/similarityConfig');
const { openLibraryDatabase } = require('../database/store');
const { TrackAnalyzer } = require('../services/trackAnalyzer');

try {
  os.setPriority(os.constants.priority.PRIORITY_LOW);
} catch {
  // Not permitted everywhere; the analysis also works at normal priority.
}

// Songs arrive one at a time here; EMBEDDING_WORKERS is for the bulk analysis.
const config = { ...readSimilarityConfig(), workers: 1 };
const engine = new EmbeddingPool(config, { ffmpegPath });
const lock = new AnalysisLock(resolveIndexPath());
const db = openLibraryDatabase(resolveIndexPath());
// Nothing waits for this process, so it can give way to other writers.
db.exec('PRAGMA busy_timeout = 15000');
const analyzer = new TrackAnalyzer({ db, config, engine });

// The bot sends one request at a time.
process.on('message', async ({ key }) => {
  let result;
  try {
    // A bulk analysis can take long, and may include this track. Its memory is needed there.
    await lock.acquire({ onWait: () => engine.unload() });
    const analyzed = await analyzer.analyze(key);
    // Also completes updates that an earlier process left unfinished.
    result = { ...analyzed, graph: analyzer.syncGraph() };
  } catch (error) {
    result = { status: 'failed', error: error?.message || String(error) };
  }
  lock.release();
  if (process.connected) process.send(result);
});

process.on('disconnect', async () => {
  await engine.close();
  process.exit(0);
});
