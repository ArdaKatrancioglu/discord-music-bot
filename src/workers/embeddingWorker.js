// Background process of the bot for audio analysis. Decoding, inference, hashing, and calculating
// and writing the similarity graph all happen here, never on the event loop that sends audio.
const os = require('os');
const { ffmpegPath } = require('../core/binaries');
const { EssentiaEngine } = require('../core/essentiaEngine');
const { resolveIndexPath } = require('../core/libraryPaths');
const { readSimilarityConfig } = require('../core/similarityConfig');
const { openLibraryDatabase } = require('../database/store');
const { TrackAnalyzer } = require('../services/trackAnalyzer');

try {
  os.setPriority(os.constants.priority.PRIORITY_LOW);
} catch {
  // Not permitted everywhere; the analysis also works at normal priority.
}

const config = readSimilarityConfig();
const engine = new EssentiaEngine(config, { ffmpegPath });
const db = openLibraryDatabase(resolveIndexPath());
// Nothing waits for this process, so it can give way to other writers.
db.exec('PRAGMA busy_timeout = 15000');
const analyzer = new TrackAnalyzer({ db, config, engine });

// The bot sends one request at a time.
process.on('message', async ({ key }) => {
  try {
    const result = await analyzer.analyze(key);
    // Also completes updates that an earlier process left unfinished.
    const graph = analyzer.syncGraph();
    process.send({ ...result, graph });
  } catch (error) {
    process.send({ status: 'failed', error: error?.message || String(error) });
  }
});

process.on('disconnect', () => {
  engine.close();
  process.exit(0);
});
