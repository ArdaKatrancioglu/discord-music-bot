const fs = require('fs');
const { spawn } = require('child_process');
const readline = require('readline');
const { deserializeEmbedding } = require('./embeddings');

function engineProblem({ python, modelPath }) {
  if (!fs.existsSync(python)) return `Essentia is not installed (${python})`;
  if (!fs.existsSync(modelPath)) return `the embedding model is missing (${modelPath})`;
  return null;
}

const engineError = (message) => Object.assign(new Error(message), { code: 'ENGINE' });

// Keeps one Python process with the loaded model. Starts it on first use, and again after it
// ended. Errors with code 'ENGINE' are not caused by the audio file.
class EssentiaEngine {
  constructor(config, { ffmpegPath = 'ffmpeg' } = {}) {
    this.config = config;
    this.ffmpegPath = ffmpegPath;
    this.running = null;
  }

  start() {
    const { config } = this;
    const problem = engineProblem(config);
    if (problem) return Promise.reject(engineError(`Cannot analyze audio: ${problem}.`));
    const child = spawn(
      config.python,
      [
        config.workerScript,
        ...['--model', config.modelPath],
        ...['--ffmpeg', this.ffmpegPath],
        ...['--threads', String(config.threads)]
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const run = { child, waiting: null, stderr: '', loadMs: null };
    this.running = run;
    child.stderr.on('data', (data) => (run.stderr = (run.stderr + data).slice(-2000)));
    // Writing to a process that just ended also reports here; 'close' describes the reason.
    child.stdin.on('error', () => {});

    const end = (reason) => {
      if (this.running === run) this.running = null;
      run.waiting?.reject(engineError(`${reason}\n${run.stderr}`.trim()));
      run.waiting = null;
    };
    child.on('error', (error) => end(`The embedding engine did not start: ${error.message}`));
    child.on('close', (code, signal) => end(`The embedding engine ended (${signal || code}).`));
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      const { waiting } = run;
      run.waiting = null;
      try {
        waiting?.resolve(JSON.parse(line));
      } catch {
        waiting?.reject(engineError('The embedding engine sent an invalid response.'));
      }
    });

    run.ready = this.respond(run).then((message) => {
      run.loadMs = message.embedding_model_load_ms;
    });
    return run.ready;
  }

  // The next line of the process. It handles one request at a time.
  respond(run) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.running === run) this.running = null;
        run.child.kill('SIGKILL');
        settle(reject)(engineError('The embedding engine did not answer in time.'));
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
    if (isNew) await this.start();
    const run = this.running;
    if (!run) throw engineError('The embedding engine ended.');
    const response = this.respond(run);
    run.child.stdin.write(`${JSON.stringify({ path: file })}\n`);
    const { ok, error, audio, embedding, ...details } = await response;
    if (!ok) throw audio ? new Error(error) : engineError(error);
    const bytes = Buffer.from(embedding, 'base64');
    return {
      embedding: deserializeEmbedding(bytes, this.config.model.dimensions),
      details: { ...(isNew ? { embedding_model_load_ms: run.loadMs } : {}), ...details }
    };
  }

  close() {
    this.running?.child.kill('SIGKILL');
    this.running = null;
  }
}

module.exports = { EssentiaEngine, engineProblem };
