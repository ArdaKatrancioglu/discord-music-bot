const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { EssentiaEngine } = require('../src/core/essentiaEngine');
const { readSimilarityConfig } = require('../src/core/similarityConfig');

// Runs the real worker with real FFmpeg decoding. Only Essentia itself is replaced, by a model that
// counts patches like the original and returns the loudness of each one.
const FAKE_ESSENTIA = `
import math
import numpy as np
class TensorflowPredictEffnetDiscogs:
    def __init__(self, graphFilename, output):
        assert output == "PartitionedCall:1"
        print("native libraries write to stdout")
    def __call__(self, audio):
        assert audio.dtype == np.float32 and audio.ndim == 1
        frames = 1 + math.ceil((len(audio) - 256) / 256)
        patches = 1 + (frames - 128) // 62
        rows = [np.full(1280, np.abs(audio[i * 62 * 256:][:32768]).mean()) for i in range(patches)]
        return np.array(rows, dtype=np.float32)
`;

const python = ['python3', 'python'].find(
  (name) => spawnSync(name, ['-c', 'import numpy']).status === 0
);
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const skip = python && hasFfmpeg ? false : 'needs Python with NumPy, and FFmpeg';

test('the worker decodes audio, splits long files and reports bad ones', { skip }, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-essentia-'));
  const file = (name) => path.join(directory, name);
  fs.mkdirSync(file('essentia'));
  fs.writeFileSync(
    file('essentia/__init__.py'),
    'class log:\n    infoActive = True\n    warningActive = True\n'
  );
  fs.writeFileSync(file('essentia/standard.py'), FAKE_ESSENTIA);
  const make = (name, source, ...options) => {
    const { status, stderr } = spawnSync('ffmpeg', [
      ...['-v', 'error', '-f', 'lavfi', '-i', source, ...options],
      file(name)
    ]);
    assert.equal(status, 0, String(stderr));
    return file(name);
  };
  const originalPath = process.env.PYTHONPATH;
  process.env.PYTHONPATH = directory;
  const engine = new EssentiaEngine({
    ...readSimilarityConfig({}),
    python: spawnSync(python, ['-c', 'import sys; print(sys.executable)']).stdout.toString().trim(),
    modelPath: file('essentia/standard.py'),
    trackTimeoutMs: 30000
  });
  t.after(async () => {
    if (originalPath === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = originalPath;
    const child = engine.running?.child;
    engine.close();
    if (child) await new Promise((done) => child.once('close', done));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  });

  const short = make('ünïcode şarkı.webm', 'sine=duration=10', '-ac', '2', '-ar', '48000');
  const first = await engine.embed(short);
  assert.equal(first.embedding.length, 1280);
  assert.ok(first.details.embedding_model_load_ms > 0);
  assert.ok(Math.abs(first.details.audio_seconds - 10) < 0.1);

  // 700 seconds need three parts, which have to yield the patches of a single pass.
  const long = await engine.embed(make('long.wav', 'sine=duration=700:sample_rate=16000'));
  assert.equal(long.details.embedding_model_load_ms, undefined, 'the model stays loaded');
  assert.equal(long.details.audio_seconds, 700);
  const frames = 1 + Math.ceil((700 * 16000 - 256) / 256);
  assert.equal(long.details.patches, 1 + Math.floor((frames - 128) / 62));
  assert.ok(Math.abs(long.embedding[0] - first.embedding[0]) < 0.01);

  fs.writeFileSync(file('corrupt.webm'), 'this is not audio');
  await assert.rejects(engine.embed(file('corrupt.webm')), /could not decode/);
  await assert.rejects(engine.embed(file('missing.webm')), /could not decode/);
  await assert.rejects(engine.embed(make('brief.wav', 'sine=duration=1')), /shorter/);
  await assert.rejects(engine.embed(make('silent.wav', 'anullsrc=duration=5')), /silent/);
  await engine.embed(short);
});
