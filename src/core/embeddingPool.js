const { allocateCpus, availableCpus } = require('./cpuAllocation');
const { EssentiaEngine, engineError } = require('./essentiaEngine');

const MAX_START_ATTEMPTS = 2;

// Several engines behind the interface of one. Files wait in a shared queue and go to whichever
// engine is free, so one long recording does not hold up the others. The pool only turns files
// into embeddings; its owner stores them.
class EmbeddingPool {
  constructor(config, { ffmpegPath, available = availableCpus(), warn = console.warn } = {}) {
    this.plan = allocateCpus(config, available);
    this.warn = warn;
    if (this.plan.limited)
      warn(
        `[Embeddings] ${config.workers} worker(s) with ${config.threads} thread(s) need more than` +
          ` the ${available.capacity} available CPU(s); using ${this.plan.workers} with` +
          ` ${this.plan.threads}.`
      );
    this.engines = this.plan.cpuSets.map(
      (cpus) => new EssentiaEngine({ ...config, threads: this.plan.threads }, { ffmpegPath, cpus })
    );
    this.closed = false;
    this.queue = [];
    this.reset();
  }

  get size() {
    return this.engines.length;
  }

  reset() {
    this.idle = [...this.engines];
    this.startFailures = new Map();
    this.unusable = new Set();
  }

  // Loads the model in every engine, which otherwise happens with its first file.
  start() {
    return Promise.all(this.engines.map((engine) => engine.start()));
  }

  // Returns { embedding, details, worker }. Rejects with `fatal` set when no engine can start.
  embed(file) {
    if (this.closed) return Promise.reject(engineError('The analysis was cancelled.'));
    return new Promise((resolve, reject) => {
      this.queue.push({ file, resolve, reject, retried: false });
      this.dispatch();
    });
  }

  dispatch() {
    while (this.queue.length && this.idle.length) {
      // An engine that already runs saves loading the model.
      const running = this.idle.findIndex((engine) => engine.running);
      const [engine] = this.idle.splice(Math.max(0, running), 1);
      this.process(engine, this.queue.shift());
    }
  }

  async process(engine, job) {
    try {
      const result = await engine.embed(job.file);
      this.startFailures.delete(engine);
      job.resolve({ ...result, worker: this.engines.indexOf(engine) });
    } catch (error) {
      if (this.closed) job.reject(engineError('The analysis was cancelled.'));
      else if (error.startup) this.handleStartFailure(engine, job, error);
      else if (error.code === 'ENGINE' && !error.timeout && !job.retried) {
        // The process may have been killed for another reason than this file.
        job.retried = true;
        this.queue.push(job);
      } else job.reject(error);
    }
    if (this.closed) return;
    if (!this.unusable.has(engine) && !this.idle.includes(engine)) this.idle.push(engine);
    this.dispatch();
  }

  // Not the fault of the file, which therefore keeps its place. The other engines continue when
  // one cannot start, for example because memory is short.
  handleStartFailure(engine, job, error) {
    this.queue.unshift(job);
    const failures = (this.startFailures.get(engine) || 0) + 1;
    this.startFailures.set(engine, failures);
    if (failures < MAX_START_ATTEMPTS) return;
    this.unusable.add(engine);
    if (this.unusable.size < this.size) {
      this.warn(`[Embeddings] Continuing with fewer workers: ${error.message}`);
      return;
    }
    for (const waiting of this.queue.splice(0))
      waiting.reject(engineError(error.message, { fatal: true }));
    this.reset();
  }

  // Frees the memory of the models while there is nothing to do. The next file loads one again.
  async unload() {
    await Promise.all(this.engines.map((engine) => engine.close()));
  }

  // Resolves when all processes are gone. Files that are not finished are rejected.
  async close() {
    this.closed = true;
    for (const job of this.queue.splice(0)) job.reject(engineError('The analysis was cancelled.'));
    await this.unload();
  }
}

module.exports = { EmbeddingPool };
