const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

// Run the real play pipeline with only Discord voice, yt-dlp and the network replaced.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const override = (id, exports) => {
  const original = require(id);
  require.cache[require.resolve(id)].exports = { ...original, ...exports(original) };
};

class FakeMachine extends EventEmitter {
  constructor(status) {
    super();
    this.state = { status };
  }
  move(state) {
    const old = this.state;
    this.state = state;
    this.emit('stateChange', old, state);
    if (old.status !== state.status) this.emit(state.status);
  }
}

override('@discordjs/voice', () => ({
  joinVoiceChannel(joinConfig) {
    const connection = new FakeMachine('signalling');
    connection.joinConfig = joinConfig;
    connection.subscribe = () => {};
    connection.destroy = () => connection.move({ status: 'destroyed' });
    setTimeout(() => connection.move({ status: 'ready' }), 5);
    return connection;
  },
  createAudioPlayer() {
    const player = new FakeMachine('idle');
    player.play = (resource) => {
      player.move({ status: 'buffering', resource });
      setTimeout(() => {
        if (player.state.resource === resource) player.move({ status: 'playing', resource });
      }, 15);
    };
    player.stop = () => player.move({ status: 'idle' });
    return player;
  },
  createAudioResource: () => ({})
}));

// Behavior individual tests change.
const control = {
  failingClients: 0,
  catalog: {},
  catalogDelayMs: 0,
  albumDelayMs: 0,
  upNext: async () => ({ contents: [] }),
  discordDelayMs: 0,
  metadataCalls: [],
  downloadCalls: [],
  catalogCalls: [],
  unavailable: new Set()
};
function catalogSong(id, title, artist, extra = {}) {
  return {
    video_id: id,
    title,
    artists: [{ name: artist, channel_id: 'UCartist' }],
    album: { id: 'MPREalbum', name: 'Album' },
    duration: { seconds: 200 },
    ...extra
  };
}

const videos = {
  'first song': 'aaaaaaaaaaa',
  'second song': 'bbbbbbbbbbb',
  'third song': 'ccccccccccc',
  'cancelled song': 'ddddddddddd',
  'silent song': 'eeeeeeeeeee',
  'undownloadable song': 'fffffffffff'
};
override('../../src/core/youtubeMetadata', (original) => ({
  fetchMetadataWithFallback: (input, options) =>
    original.fetchMetadataWithFallback(input, {
      ...options,
      cookiesAvailable: true,
      async fetcher(_input, { useCookies }) {
        control.metadataCalls.push(input);
        await sleep(20);
        const query = input.replace(/^ytsearch\d+:/, '');
        if (!videos[query] || (query === 'first song' && !useCookies)) {
          throw new Error('HTTP Error 403: https://media.example/?signature=private');
        }
        return {
          id: query,
          title: videos[query],
          realTitle: query,
          url: `https://www.youtube.com/watch?v=${videos[query]}`,
          duration: 180
        };
      }
    })
}));
const { musicDir } = require('../../src/core/musicIndex');
override('../../src/services/downloadService', () => ({
  async downloadTrack({ id, onAttempt }) {
    control.downloadCalls.push(id);
    await sleep(20);
    const failed = {
      useCookies: false,
      strategyKey: 'preferredAudio',
      success: false,
      durationMs: 20,
      classification: 'access-denied'
    };
    await onAttempt(failed);
    if (id === videos['undownloadable song'] || control.unavailable.has(id)) {
      throw { code: 1, classification: 'access-denied', attemptHistory: [failed] };
    }
    const attempt = { ...failed, strategyKey: 'anyAudio', success: true, bytes: 5 };
    delete attempt.classification;
    await onAttempt(attempt);
    const filePath = path.join(musicDir, `${id}_song.webm`);
    fs.writeFileSync(filePath, 'audio');
    return { filePath, attemptHistory: [failed, attempt] };
  }
}));
override('../../src/core/youtubeMusicMetadata', ({ YouTubeMusicResolver }) => ({
  YouTubeMusicResolver: class extends YouTubeMusicResolver {
    constructor(options) {
      super({
        ...options,
        minGapMs: 10,
        async createClient() {
          if (control.failingClients-- > 0) throw new Error('offline');
          return {
            async search(query) {
              control.catalogCalls.push(`search:${query}`);
              await sleep(control.catalogDelayMs);
              return { songs: { contents: control.catalog[query] || [] } };
            },
            async getInfo(id) {
              control.catalogCalls.push(`info:${id}`);
              return { getUpNext: () => control.upNext(id) };
            },
            async getAlbum(id) {
              control.catalogCalls.push(`album:${id}`);
              await sleep(control.albumDelayMs);
              return {
                header: {
                  year: '2013',
                  thumbnails: [{ url: 'https://img.example/large', width: 900 }]
                }
              };
            }
          };
        }
      });
    }
  }
}));
require('../../src/services/playerUiService').startPlayerUi = async () => {};
require('../../src/services/playerUiService').requestPlayerUpdate = async () => {};
global.fetch = async () => ({ ok: true, status: 200, json: async () => [] });

const { handlePlayRequest } = require('../../src/services/playService');
const { handleMessage } = require('../../src/commands/commandHandler');
const { sessions, clearIdleDisconnectTimer } = require('../../src/core/sessionManager');
const { stopSession } = require('../../src/services/sessionControlService');

const guilds = Array.from({ length: 20 }, (_, i) => `g${i + 1}`);
const client = {
  guilds: { cache: new Map(guilds.map((id) => [id, { voiceAdapterCreator: {} }])) }
};
function createMessage(guildId, content) {
  const replies = [];
  const record = async (text) => {
    await sleep(control.discordDelayMs);
    replies.push(text);
    return {
      edit: async (payload) => void (await record(payload.content)),
      delete: async () => void replies.push('(deleted)')
    };
  };
  return {
    replies,
    content,
    guild: { id: guildId },
    channel: { send: async () => {} },
    author: { id: `user-${guildId}`, username: 'User' },
    member: { voice: { channel: { id: `voice-${guildId}`, guild: { id: guildId } } } },
    reply: async (text) => record(text)
  };
}

async function capture(run) {
  const { log, warn, error } = console;
  const lines = [];
  console.log = (line) => lines.push(String(line));
  console.warn = console.error = () => {};
  try {
    const result = await run(lines);
    return { lines: lines.filter((line) => line.startsWith('[PERF]')), result };
  } finally {
    Object.assign(console, { log, warn, error });
  }
}
async function until(condition) {
  for (let i = 0; i < 200 && !condition(); i++) await sleep(10);
  assert.ok(condition(), 'timed out');
}
const stageOf = (line) => line.split(/\s+/)[1];
const find = (lines, stage) => lines.filter((line) => stageOf(line) === stage);
const number = (line, pattern) => Number(line.match(pattern)[1]);
const byRequest = (lines) => Object.groupBy(lines, (line) => line.match(/req-\w+/)[0]);

// Stops everything and clears the two-minute timers that would keep the process alive.
async function shutDown() {
  for (const session of sessions.values()) stopSession(session);
  await sleep(20);
  for (const session of sessions.values()) clearIdleDisconnectTimer(session);
}

module.exports = {
  capture,
  catalogSong,
  client,
  control,
  createMessage,
  find,
  handleMessage,
  handlePlayRequest,
  number,
  byRequest,
  sessions,
  shutDown,
  sleep,
  stageOf,
  stopSession,
  until,
  videos
};
