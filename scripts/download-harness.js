// Runs the real download feature, from a Discord message to the bytes of the ZIP, for tests and
// the benchmark. Only the outside world is replaced: Discord, the yt-dlp and ffmpeg processes and
// YouTube Music. Load it after scripts/test-env.js, which provides a disposable library, and set
// environment variables before. It lives here because node --test runs every file below test/.
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const zlib = require('node:zlib');

process.env.DOWNLOAD_PUBLIC_BASE_URL ??= 'https://music.example.com';
process.env.USE_COOKIES = 'false';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// What "YouTube" offers. A video is { title, durationMs, failures: [stderr, …], size, ext };
// failures are returned first, one per yt-dlp run.
const videos = new Map();
const playlists = new Map(); // list ID -> { title, ids }
const searches = new Map(); // text -> video ID, for regular YouTube
const songs = new Map(); // text -> YouTube Music song
const songDetails = new Map(); // video ID -> YouTube Music metadata
const runs = []; // { kind, id, startedAt, endedAt }

function answer(kind, args) {
  const input = args.at(-1);
  const listed = kind === 'playlist' && playlists.get(new URL(input).searchParams.get('list'));
  if (kind === 'playlist') {
    if (!listed) return { error: 'The playlist does not exist.' };
    const end = Number(args[args.indexOf('--playlist-end') + 1]) || Infinity;
    const line = (id) =>
      `${id}\t${videos.get(id)?.title || `Listed ${id}`}\t${listed.title || ''}`;
    return { stdout: listed.ids.slice(0, end).map(line).join('\n') };
  }
  const id = input.startsWith('ytsearch1:')
    ? searches.get(input.slice('ytsearch1:'.length))
    : new URL(input).searchParams.get('v');
  if (!id) return { stdout: '' };
  const video = videos.get(id);
  if (!video) return { id, error: 'Video unavailable' };
  const error = video.failures?.shift();
  if (error) return { id, error };
  const json = {
    id,
    title: video.title,
    webpage_url: `https://www.youtube.com/watch?v=${id}`,
    duration: 180
  };
  if (kind === 'metadata') return { id, stdout: JSON.stringify(json) };
  const file = args[args.indexOf('-o') + 1].replace('%(ext)s', video.ext || 'webm');
  return {
    id,
    delayMs: video.durationMs,
    stdout: args.includes('--print') ? `[bot-metadata] ${JSON.stringify(json)}\n` : '',
    finish: () => fs.writeFileSync(file, audioOf(id, video.size))
  };
}

// Deterministic, so a test can compare what arrived with what the "provider" sent, and as hard to
// compress as real audio.
function audioOf(id, size = 4096) {
  const key = crypto.createHash('md5').update(id).digest();
  return crypto.createCipheriv('aes-128-ctr', key, Buffer.alloc(16)).update(Buffer.alloc(size));
}

// What the conversions did, and how long each one takes at least.
const conversions = { active: 0, peak: 0, durationMs: 0 };

// The audio here is not real, so "converting" it to MP3 keeps the bytes. The reported length fits
// their number at the bitrate of the real conversion.
function fakeFfmpeg(args) {
  const input = args[args.indexOf('-i') + 1];
  const proc = Object.assign(new EventEmitter(), {
    stderr: new EventEmitter(),
    kill() {}
  });
  const output = args.at(-1);
  if (output !== input) {
    conversions.peak = Math.max(conversions.peak, ++conversions.active);
    fs.promises
      .copyFile(input, output)
      .then(() => sleep(conversions.durationMs))
      .then(
        () => 0,
        () => 1
      )
      .then((code) => {
        conversions.active--;
        proc.emit('close', code);
      });
  } else
    setImmediate(() => {
      const seconds = fs.statSync(input).size / 24_000;
      const clock = [seconds / 3600, (seconds / 60) % 60].map((n) =>
        String(Math.floor(n)).padStart(2, '0')
      );
      const rest = (seconds % 60).toFixed(2).padStart(5, '0');
      proc.stderr.emit('data', `Duration: ${clock.join(':')}:${rest}\nStream #0:0: Audio: opus`);
      proc.emit('close', 1);
    });
  return proc;
}

childProcess.spawn = (binary, args) => {
  if (/ffmpeg(?:\.exe)?$/i.test(binary)) return fakeFfmpeg(args);
  const kind = args.includes('--flat-playlist')
    ? 'playlist'
    : args.includes('--dump-json')
      ? 'metadata'
      : 'download';
  const { id, error, stdout, delayMs = 0, finish } = answer(kind, args);
  const run = { kind, id, startedAt: performance.now(), endedAt: null };
  runs.push(run);
  const proc = Object.assign(new EventEmitter(), {
    pid: 1,
    stdout: Object.assign(new EventEmitter(), { setEncoding() {} }),
    stderr: Object.assign(new EventEmitter(), { setEncoding() {} })
  });
  setImmediate(async () => {
    if (stdout) proc.stdout.emit('data', stdout);
    if (delayMs) await sleep(delayMs);
    if (error) proc.stderr.emit('data', `ERROR: [youtube] ${id}: ${error}\n`);
    finish?.();
    run.endedAt = performance.now();
    proc.emit('close', error ? 1 : 0);
  });
  return proc;
};

const { YouTubeMusicResolver } = require('../src/core/youtubeMusicMetadata');
YouTubeMusicResolver.prototype.search = async (query) => ({
  track: songs.get(query) || null,
  reason: songs.has(query) ? null : 'no-match'
});
YouTubeMusicResolver.prototype.resolve = async ({ id }) => songDetails.get(id) || null;

const { config } = require('../src/core/downloadConfig');
config.httpPort = 0; // Any free port.
const { addTrackToCache, listAllCachedTracksUnique, musicDir } = require('../src/core/musicIndex');
const { getDatabase } = require('../src/database/store');
const { indexCachedTrack } = require('../src/services/cacheSearchService');
const downloadHttp = require('../src/services/downloadHttpService');
const { handleMessage } = require('../src/commands/commandHandler');

// A library track with its own audio file.
async function addLibraryTrack({ id, title, artist = null, size, ext = 'opus', ...rest }) {
  const filePath = path.join(musicDir, `${id}_${title.replace(/\W/g, '')}.${ext}`);
  fs.writeFileSync(filePath, audioOf(id, size));
  const track = addTrackToCache({
    id,
    title,
    artist,
    videoTitle: title,
    titleSan: title.replace(/\W/g, '_') || id,
    filePath,
    url: `https://www.youtube.com/watch?v=${id}`,
    ...rest
  });
  await indexCachedTrack(track);
  return track;
}

// One user in one channel. Every message the bot sends is { payload, edits }, as plain objects.
function createUser(name = 'ZeWhiteRabbit', { channelId = 'channel' } = {}) {
  const replies = [];
  const plain = (payload) => JSON.parse(JSON.stringify(payload));
  return {
    id: `id-${name}`,
    replies,
    // Resolves when the command is answered, like the bot's own handler.
    async say(content) {
      await handleMessage(
        {},
        {
          content,
          author: { id: `id-${name}`, username: name, bot: false },
          guild: { id: 'guild' },
          channel: { id: channelId },
          async reply(payload) {
            const sent = { payload: plain(payload), edits: [], at: performance.now() };
            replies.push(sent);
            return {
              async edit(next) {
                sent.edits.push({ ...plain(next), at: performance.now() });
              }
            };
          }
        }
      );
      return replies.at(-1);
    },
    // Resolves when the request behind a message has ended, to its last state.
    async result(sent = replies.at(-1), timeoutMs = 60_000) {
      const deadline = performance.now() + timeoutMs;
      for (;;) {
        const last = sent.edits.at(-1) || sent.payload;
        const title = last.embeds?.[0]?.title;
        const cancelled = last.embeds?.[0]?.description === 'Download cancelled.';
        if (cancelled || title === 'Download ready' || title === 'Download failed') return view(last);
        if (performance.now() > deadline) throw new Error(`No result, only: ${title}`);
        await sleep(5);
      }
    }
  };
}

// The parts of a message a user sees.
function view(payload) {
  const [embed] = payload.embeds;
  const button = payload.components?.[0]?.components?.[0];
  return {
    title: embed.title,
    description: embed.description || '',
    thumbnail: embed.thumbnail?.url,
    fields: Object.fromEntries((embed.fields || []).map(({ name, value }) => [name, value])),
    button,
    path: button?.url ? new URL(button.url).pathname : null,
    text: JSON.stringify(payload)
  };
}

function request(pathname, { method = 'GET', headers = {} } = {}) {
  const { port } = harness.server.address();
  return new Promise((resolve, reject) => {
    const req = http.request({ port, path: pathname, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
      );
    });
    req.on('error', reject);
    req.end();
  });
}

// Independent of the writer: [{ name, data, mode, method }] from the central directory.
function readZip(buffer) {
  const end = buffer.length - 22;
  if (buffer.readUInt32LE(end) !== 0x06054b50) throw new Error('no end of central directory');
  const entries = [];
  let at = buffer.readUInt32LE(end + 16);
  for (let index = 0; index < buffer.readUInt16LE(end + 10); index++) {
    const nameLength = buffer.readUInt16LE(at + 28);
    const local = buffer.readUInt32LE(at + 42);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const stored = buffer.subarray(start, start + buffer.readUInt32LE(at + 20));
    const data = buffer.readUInt16LE(at + 10) === 8 ? zlib.inflateRawSync(stored) : stored;
    if (data.length !== buffer.readUInt32LE(at + 24)) throw new Error('size mismatch');
    if (zlib.crc32(data) !== buffer.readUInt32LE(at + 16)) throw new Error('checksum mismatch');
    entries.push({
      name: buffer.toString('utf8', at + 46, at + 46 + nameLength),
      method: buffer.readUInt16LE(at + 10),
      mode: buffer.readUInt32LE(at + 38) >>> 16,
      data
    });
    at += 46 + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
  }
  return entries;
}

const harness = {
  addLibraryTrack,
  audioOf,
  config,
  conversions,
  createUser,
  downloadHttp,
  getDatabase,
  listAllCachedTracksUnique,
  musicDir,
  playlists,
  readZip,
  request,
  runs,
  searches,
  server: null,
  sleep,
  songDetails,
  songs,
  videos,
  view,
  async start() {
    harness.server = await downloadHttp.startDownloadHttpServer();
  },
  stop: () => downloadHttp.stopDownloadHttpServer({ graceMs: 0 })
};

module.exports = harness;
