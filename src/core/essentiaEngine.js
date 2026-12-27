const fs = require('fs');
const { spawn } = require('child_process');
const readline = require('readline');
const { deserializeEmbedding } = require('./embeddings');

// An idle engine ends at once when its input closes; one that is calculating may not notice.
const CLOSE_GRACE_MS = 2000;

function engineProblem({ python, modelPath }) {
  if (!fs.existsSync(python)) return `Essentia is not installed (${python})`;
  if (!fs.existsSync(modelPath)) return `the embedding model is missing (${modelPath})`;
  return null;
}

const engineError = (message, details) =>
  Object.assign(new Error(message), { code: 'ENGINE', ...details });

// The last resort for process.exit() and unexpected errors.
const liveChildren = new Set();
process.on('exit', () => {
  for (const child of liveChildren) child.kill('SIGKILL');
});

// Keeps one Python process with the loaded model. Starts it on first use, and again after it
// ended. Errors with code 'ENGINE' are not caused by the audio file; `startup` marks those from
// before the model was loaded, `timeout` a process that did not answer.
class EssentiaEngine {
  constructor(config, { ffmpegPath = 'ffmpeg', cpus = null } = {}) {
    this.config = config;
    this.ffmpegPath = ffmpegPath;
    this.cpus = cpus;
    this.running = null;
    this.runs = new Set();
  }

  // Resolves with { loadMs, cpus } once the model is loaded.
  async start() {
    if (!this.running) this.launch();
    return this.running.ready;
  }

  launch() {
    const { config } = this;
    const problem = engineProblem(config);
    if (problem) throw engineError(`Cannot analyze audio: ${problem}.`, { startup: true });
    const child = spawn(
      config.python,
      [
        config.workerScript,
        ...['--model', config.modelPath],
        ...['--ffmpeg', this.ffmpegPath],
        ...['--threads', String(config.threads)],
        ...['--parent-pid', String(process.pid)],
        ...(this.cpus ? ['--cpus', this.cpus.join(',')] : [])
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const run = { child, waiting: null, stderr: '' };
    this.running = run;
    this.runs.add(run);
    liveChildren.add(child);
    child.stderr.on('data', (data) => (run.stderr = (run.stderr + data).slice(-2000)));
    // Writing to a process that just ended also reports here; 'close' describes the reason.
    child.stdin.on('error', () => {});

    run.ended = new Promise((resolve) => {
      const end = (reason) => {
        if (this.running === run) this.running = null;
        this.runs.delete(run);
        liveChildren.delete(child);
        run.waiting?.reject(engineError(`${reason}\n${run.stderr}`.trim()));
        run.waiting = null;
        resolve();
      };
      child.on('error', (error) => end(`The embedding engine did not start: ${error.message}`));
      child.on('close', (code, signal) => end(`The embedding engine ended (${signal || code}).`));
    });
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      const { waiting } = run;
      run.waiting = null;
      try {
        waiting?.resolve(JSON.parse(line));
      } catch {
        waiting?.reject(engineError('The embedding engine sent an invalid response.'));
      }
    });

    run.ready = this.respond(run).then(
      (message) => ({ loadMs: message.embedding_model_load_ms, cpus: message.cpus || null }),
      (error) => {
        throw Object.assign(error, { startup: true });
      }
    );
  }

  // The next line of the process. It handles one request at a time.
  respond(run) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.running === run) this.running = null;
        run.child.kill('SIGKILL');
        settle(reject)(
          engineError('The embedding engine did not answer in time.', { timeout: true })
        );
      }, this.config.trackTimeoutMs);
      const settle = (callback) => (value) => {
        clearTimeout(timer);
        callback(value);
      };
      run.waiting = { resolve: settle(resolve), reject: settle(reject) };
    });
  }

  // Returns { embedding, details }. Call it again only after it settled.
  async embed(file) {
    const isNew = !this.running;
    const { loadMs } = await this.start();
    const run = this.running;
    if (!run) throw engineError('The embedding engine ended.');
    const response = this.respond(run);
    run.child.stdin.write(`${JSON.stringify({ path: file })}\n`);
    const { ok, error, audio, embedding, ...details } = await response;
    if (!ok) throw audio ? new Error(error) : engineError(error);
    const bytes = Buffer.from(embedding, 'base64');
    return {
      embedding: deserializeEmbedding(bytes, this.config.model.dimensions),
      details: { ...(isNew ? { embedding_model_load_ms: loadMs } : {}), ...details }
    };
  }

  // Resolves when all processes of this engine are gone. A running request is rejected.
  async close() {
    this.running = null;
    await Promise.all(
      [...this.runs].map(async ({ child, ended }) => {
        child.stdin.end();
        const timer = setTimeout(() => child.kill('SIGKILL'), CLOSE_GRACE_MS);
        await ended;
        clearTimeout(timer);
      })
    );
  }
}

module.exports = { EssentiaEngine, engineError, engineProblem };
