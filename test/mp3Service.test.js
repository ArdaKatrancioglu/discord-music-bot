// The conversion to MP3 with the real ffmpeg.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ffmpegPath } = require('../src/core/binaries');
const { audioDuration, mp3Chunks, mp3Size } = require('../src/services/mp3Service');
const { createArchive } = require('../src/services/zipArchiveService');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mp3-test-'));
const webm = path.join(directory, 'şarkı.webm');
const broken = path.join(directory, 'broken.webm');

// A checkout may have a placeholder in bin/ instead of the real program.
const skip = spawnSync(ffmpegPath, ['-version']).status !== 0 && 'ffmpeg does not run here';

test.before(() => {
  if (skip) return;
  const source = ['-f', 'lavfi', '-i', 'anoisesrc=d=20:r=48000'];
  execFileSync(ffmpegPath, ['-v', 'error', ...source, '-c:a', 'libopus', webm]);
  fs.writeFileSync(broken, 'this is not audio');
});
test.after(() => fs.rmSync(directory, { recursive: true, force: true }));

test('a webm becomes a complete MP3 that fits the size announced for it', { skip }, async () => {
  const duration = await audioDuration(webm);
  assert.ok(Math.abs(duration - 20) < 0.1, `${duration} s`);
  const mp3 = path.join(directory, 'out.mp3');
  fs.writeFileSync(mp3, Buffer.concat(await Array.fromAsync(mp3Chunks(webm))));
  const { size } = fs.statSync(mp3);
  assert.ok(size > 20 * 24_000 * 0.98 && size <= mp3Size(duration), `${size} bytes`);
  assert.ok(Math.abs((await audioDuration(mp3)) - 20) < 0.2);
  const decode = ['-v', 'error', '-xerror', '-f', 'mp3', '-i', mp3, '-f', 'null', '-'];
  execFileSync(ffmpegPath, decode);
});

test('unreadable audio has no duration and fails to convert', { skip }, async () => {
  assert.equal(await audioDuration(broken), null);
  await assert.rejects(Array.fromAsync(mp3Chunks(broken)), /MP3 conversion failed/);
});

test('an abort ends the conversion', { skip }, async () => {
  const controller = new AbortController();
  await assert.rejects(
    async () => {
      for await (const chunk of mp3Chunks(webm, { signal: controller.signal })) {
        assert.ok(chunk.length);
        controller.abort();
      }
    },
    { name: 'AbortError' }
  );
});

test('an archive never grows beyond the space reserved for it', { skip }, async () => {
  const entries = [{ name: 'a.mp3', filePath: webm, read: (options) => mp3Chunks(webm, options) }];
  const outPath = path.join(directory, 'out.zip');
  await assert.rejects(
    createArchive({ outPath, entries, maxBytes: 50_000 }),
    /larger than expected/
  );
  assert.ok(fs.statSync(outPath).size <= 50_000);
});
