const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork, spawn, spawnSync } = require('node:child_process');

// Ends the command-line tools in every way while real workers and FFmpeg processes are busy. Only
// Essentia is replaced.
const python = ['/opt/essentia/bin/python', 'python3', 'python'].find(
  (name) => spawnSync(name, ['-c', 'import numpy']).status === 0
);
const timeout = 60000;
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const root = path.join(__dirname, '..');
const skip = python && hasFfmpeg ? false : 'needs Python with NumPy, and FFmpeg';

// Every analysis takes half a second per part, and each worker leaves its process ID and CPUs.
const SLOW_ESSENTIA = `
import os, time
import numpy as np
class TensorflowPredictEffnetDiscogs:
    def __init__(self, graphFilename, output):
        cpus = sorted(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else []
        with open(os.path.join(os.environ["TEST_PIDS"], str(os.getpid())), "w") as file:
            file.write(",".join(map(str, cpus)))
    def __call__(self, audio):
        end = time.time() + 0.5
        while time.time() < end: pass
        return np.array([1 + np.sin(np.arange(1280) * len(audio))], dtype=np.float32)
`;

function isRunning(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    // A zombie has ended; removing it is the job of the container's init process.
    return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return true;
  }
}

async function until(condition, what, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  while (!condition()) {
    assert.ok(Date.now() < end, `timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// Starts a command-line tool with two workers on a library of long recordings.
function startTool(t, script, args) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-lifecycle-'));
  const file = (name) => path.join(directory, name);
  for (const name of ['essentia', 'pids', 'data/music'])
    fs.mkdirSync(file(name), { recursive: true });
  fs.writeFileSync(
    file('essentia/__init__.py'),
    'class log:\n    infoActive = True\n    warningActive = True\n'
  );
  fs.writeFileSync(file('essentia/standard.py'), SLOW_ESSENTIA);
  // Longer than one part, so that FFmpeg still runs during the analysis.
  const recording = file('data/music/lifecycle00_Song_0.wav');
  const { status } = spawnSync('ffmpeg', [
    ...['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=700:sample_rate=8000', recording]
  ]);
  assert.equal(status, 0);
  for (let i = 1; i < 6; i++)
    fs.copyFileSync(recording, file(`data/music/lifecycle0${i}_Song_${i}.wav`));
  const env = {
    ...process.env,
    BOT_DATA_DIR: file('data'),
    EMBEDDING_PYTHON: spawnSync(python, ['-c', 'import sys; print(sys.executable)'])
      .stdout.toString()
      .trim(),
    EMBEDDING_MODEL_PATH: file('essentia/standard.py'),
    EMBEDDING_WORKERS: '2',
    EMBEDDING_THREADS: '1',
    PYTHONPATH: directory,
    TEST_PIDS: file('pids')
  };
  delete env.MUSIC_INDEX_PATH;
  // Registers the files in a new database, as the bot does when it starts.
  const prepared = spawnSync(process.execPath, ['-e', 'require("./src/core/musicIndex")'], {
    cwd: root,
    env
  });
  assert.equal(prepared.status, 0, String(prepared.stderr));
  const tool = spawn(process.execPath, [path.join(root, 'scripts', script), ...args], {
    cwd: root,
    env
  });
  const run = {
    tool,
    env,
    output: '',
    workers: () => fs.readdirSync(file('pids')).map(Number),
    cpus: () =>
      fs.readdirSync(file('pids')).map((pid) => fs.readFileSync(file(`pids/${pid}`), 'utf8')),
    exited: new Promise((resolve) => tool.on('close', (code, signal) => resolve({ code, signal })))
  };
  for (const stream of [tool.stdout, tool.stderr])
    stream.on('data', (data) => (run.output += data));
  t.after(async () => {
    tool.kill('SIGKILL');
    await run.exited;
    // Fails on Windows while a leftover FFmpeg has one of the recordings open.
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 20 });
  });
  run.assertNothingRuns = async () => {
    await until(() => !run.workers().some(isRunning), 'workers still run', 5000);
    if (process.platform !== 'linux') return;
    const leftovers = () =>
      fs.readdirSync('/proc').filter((pid) => {
        try {
          return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(directory);
        } catch {
          return false;
        }
      });
    await until(() => !leftovers().length, 'FFmpeg still runs', 5000);
  };
  return run;
}

test(
  'the benchmark uses its workers and leaves no process behind',
  { skip, timeout },
  async (t) => {
    const run = startTool(t, 'benchmark-embeddings.js', ['--tracks', '4', '--configs', '2x1,1x1']);
    assert.deepEqual(await run.exited, { code: 0, signal: null }, run.output);
    assert.equal(run.workers().length, 3);
    assert.match(run.output, /2 x 1 .*\d+\.\d min/);
    await run.assertNothingRuns();
    if (process.platform === 'linux') {
      const cpus = run.cpus();
      assert.ok(cpus.every((list) => /^\d+$/.test(list)));
      assert.equal(new Set(cpus).size, 2, 'the two parallel workers had different CPUs');
    }
  }
);

test(
  'the background worker waits for a bulk analysis and does not repeat it',
  { skip },
  async (t) => {
    const run = startTool(t, 'embeddings.js', ['analyze']);
    await until(() => run.workers().length === 2, `workers did not start: ${run.output}`);
    const background = fork(path.join(root, 'src/workers/embeddingWorker.js'), [], {
      env: run.env,
      // Not the test library that this process was started with.
      execArgv: [],
      stdio: 'ignore'
    });
    const exited = new Promise((resolve) => background.on('exit', resolve));
    t.after(() => background.kill('SIGKILL'));
    const answer = new Promise((resolve, reject) => {
      background.once('message', resolve);
      background.once('exit', (code) => reject(new Error(`The background worker ended: ${code}`)));
    });
    answer.catch(() => {});
    background.send({ key: 6 });
    assert.deepEqual(await run.exited, { code: 0, signal: null }, run.output);
    assert.match(run.output, /Done: 6 analyzed, 0 failed/);
    const { status, graph } = await answer;
    assert.equal(status, 'current');
    assert.equal(graph.tracks, 6);
    assert.equal(run.workers().length, 2, 'it did not even load the model');
    background.disconnect();
    await exited;
    await run.assertNothingRuns();
  }
);

// Windows cannot deliver signals: there every one of them is an unexpected end of the parent.
describe('interruptions', { skip, timeout, concurrency: 3 }, () => {
  for (const signal of ['SIGKILL', 'SIGTERM', 'SIGINT'])
    for (const script of ['embeddings.js', 'benchmark-embeddings.js'])
      test(`${signal} during ${script} leaves no process behind`, async (t) => {
        const run = startTool(
          t,
          script,
          script === 'embeddings.js' ? ['analyze'] : ['--tracks', '6']
        );
        await until(() => run.workers().length === 2, `workers did not start: ${run.output}`);
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.ok(run.workers().every(isRunning));
        run.tool.kill(signal);
        const { code } = await run.exited;
        if (process.platform !== 'win32' && signal !== 'SIGKILL')
          assert.equal(code, signal === 'SIGINT' ? 130 : 143, run.output);
        await run.assertNothingRuns();
      });
});
