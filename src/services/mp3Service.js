// Converts library audio to MP3 while it is being packed. The library keeps the original files.
//
// The bitrate is constant, so the size is known from the duration before any work is done, and the
// output needs no header that is only written at the end: it can go straight into the archive.
const { spawn } = require('child_process');
const os = require('os');
const { ffmpegPath } = require('../core/binaries');

const BITRATE_KBPS = 192;
const BYTES_PER_SECOND = (BITRATE_KBPS * 1000) / 8;
// Room for tags, encoder padding and a slightly inexact duration.
const SIZE_MARGIN_BYTES = 2 * BYTES_PER_SECOND;
const PROBE_TIMEOUT_MS = 30_000;

// Upper bound of the MP3 made from audio of this length.
function mp3Size(seconds) {
  return Math.ceil(seconds * BYTES_PER_SECOND) + SIZE_MARGIN_BYTES;
}

function run(args, options) {
  const child = spawn(ffmpegPath, ['-hide_banner', '-nostdin', ...args], {
    windowsHide: true,
    ...options
  });
  let stderr = '';
  child.stderr.on('data', (data) => (stderr = (stderr + data).slice(-8000)));
  const ended = new Promise((resolve) => {
    child.once('error', (error) => resolve({ error, stderr }));
    child.once('close', (code) => resolve({ code, stderr }));
  });
  return { child, ended };
}

// The length of a file's audio in seconds, or null when ffmpeg finds no audio of known length.
async function audioDuration(filePath) {
  // Without an output ffmpeg only describes the input, and always exits with an error.
  const { ended } = run(['-i', filePath], {
    stdio: ['ignore', 'ignore', 'pipe'],
    timeout: PROBE_TIMEOUT_MS
  });
  const { error, stderr } = await ended;
  if (error) throw error;
  const match = /Duration: (\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(stderr);
  if (!match || !/Stream #.*Audio:/.test(stderr)) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

// Yields the file as MP3. Throws when the conversion fails or is aborted, also after some output.
async function* mp3Chunks(filePath, { signal } = {}) {
  signal?.throwIfAborted();
  const { child, ended } = run(
    [
      ...['-loglevel', 'error', '-i', filePath],
      ...['-map', '0:a:0', '-c:a', 'libmp3lame', '-b:a', `${BITRATE_KBPS}k`],
      ...['-write_xing', '0', '-f', 'mp3', 'pipe:1']
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  try {
    // Playback uses ffmpeg too and must not stutter because of a download.
    os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // It may have ended already.
  }
  const kill = () => child.kill('SIGKILL');
  signal?.addEventListener('abort', kill, { once: true });
  try {
    yield* child.stdout;
    const { code, error, stderr } = await ended;
    signal?.throwIfAborted();
    if (error) throw error;
    if (code !== 0) throw new Error(`MP3 conversion failed (${code}): ${stderr.trim()}`);
  } finally {
    signal?.removeEventListener('abort', kill);
    kill();
  }
}

module.exports = { audioDuration, mp3Chunks, mp3Size };
