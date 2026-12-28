const path = require('path');
const { fork } = require('child_process');
const { engineProblem } = require('../core/essentiaEngine');
const { getTrackKey } = require('../core/musicIndex');
const { readSimilarityConfig } = require('../core/similarityConfig');
const { createTrace } = require('./perfService');

// Analyzes new songs in a background process, one at a time. Nothing here is awaited by playback
// and nothing here throws.

const WORKER = path.join(__dirname, '..', 'workers', 'embeddingWorker.js');
// Lets the song that was just requested start before any work begins.
const START_DELAY_MS = 5000;
// Unloads the model, which takes several hundred megabytes, when nothing was added for a while.
const IDLE_EXIT_MS = 5 * 60 * 1000;
// Between two songs, so that a waiting bulk analysis gets its turn (see AnalysisLock).
const PAUSE_MS = 300;

class EmbeddingQueue {
  constructor({
    config = readSimilarityConfig(),
    spawnWorker = () => fork(WORKER, [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }),
    startDelayMs = START_DELAY_MS,
    idleExitMs = IDLE_EXIT_MS,
    pauseMs = PAUSE_MS,
    onAnalyzed = () => {}
  } = {}) {
    Object.assign(this, { config, spawnWorker, startDelayMs, idleExitMs, pauseMs, onAnalyzed });
    this.pending = [];
    // Every track is tried once per run of the bot, so a broken file is not analyzed forever.
    this.seen = new Set();
    this.current = null;
    this.worker = null;
    this.timer = null;
    this.reportedProblem = false;
  }

  isAvailable() {
    if (!this.config.enabled) return false;
    const problem = engineProblem(this.config);
    if (problem && !this.reportedProblem) console.log(`[Similarity] Analysis is off: ${problem}.`);
    this.reportedProblem = Boolean(problem);
    return !problem;
  }

  // Returns whether the track was added to the queue.
  schedule(track) {
    try {
      if (!this.isAvailable()) return false;
      const key = getTrackKey(track);
      if (key === null || this.seen.has(key)) return false;
      this.seen.add(key);
      this.pending.push({ key, trackId: track.id || null });
      if (!this.current) this.wait(this.startDelayMs, () => this.next());
      return true;
    } catch (error) {
      console.warn('[Similarity] Could not schedule the analysis:', error?.message);
      return false;
    }
  }

  wait(delayMs, callback) {
    clearTimeout(this.timer);
    this.timer = setTimeout(callback, delayMs);
    this.timer.unref();
  }

  next() {
    if (this.current) return;
    this.current = this.pending.shift() || null;
    if (!this.current) {
      this.wait(this.idleExitMs, () => this.stopWorker());
      return;
    }
    try {
      this.worker ||= this.startWorker();
      this.worker.send({ key: this.current.key }, (error) => {
        if (error) this.finish({ status: 'failed', error: error.message });
      });
    } catch (error) {
      this.finish({ status: 'failed', error: error?.message });
    }
  }

  startWorker() {
    const worker = this.spawnWorker();
    worker.on('message', (result) => {
      if (this.worker === worker) this.finish(result);
    });
    const end = (reason) => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.finish({ status: 'failed', error: `The analysis process ended (${reason}).` });
    };
    worker.on('error', (error) => end(error.message));
    worker.on('exit', (code, signal) => end(signal || code));
    return worker;
  }

  finish(result) {
    const task = this.current;
    if (!task) return;
    this.current = null;
    this.report(task, result);
    if (result.status === 'analyzed' || result.status === 'current') this.onAnalyzed(task.key);
    this.wait(this.pauseMs, () => this.next());
  }

  report({ key, trackId }, { status, error, details = {}, graph = {} }) {
    const track = trackId || key;
    if (status === 'failed') {
      console.warn('[Similarity] Could not analyze a track:', { track, error });
      return;
    }
    if (status !== 'analyzed') return;
    console.log(
      `[Similarity] Analyzed ${track} in ${(details.embedding_total_ms / 1000).toFixed(1)}s,` +
        ` updated ${graph.updatedTracks} track(s) in the graph.`
    );
    const trace = createTrace();
    trace.setTrack({ id: track });
    for (const [name, value] of Object.entries({ ...details, ...graph }))
      if (name.endsWith('_ms')) trace.record(name, value);
  }

  stopWorker() {
    const { worker } = this;
    this.worker = null;
    // The process ends itself, and its engine, when the connection closes.
    if (worker?.connected) worker.disconnect();
  }

  close() {
    clearTimeout(this.timer);
    this.pending = [];
    this.current = null;
    this.stopWorker();
  }
}

// The current song may have a successor in the graph from now on.
function reportAnalyzed(key) {
  try {
    // Loaded lazily, because the scheduler needs modules that load this file.
    require('./autoplaySchedulerService').reconsiderAutoplay(key);
  } catch (error) {
    console.warn('[Autoplay] Could not use a new analysis:', error?.message);
  }
}

const queue = new EmbeddingQueue({ onAnalyzed: reportAnalyzed });

module.exports = {
  EmbeddingQueue,
  closeEmbeddingQueue: () => queue.close(),
  reportAnalyzed,
  scheduleEmbedding: (track) => queue.schedule(track)
};
