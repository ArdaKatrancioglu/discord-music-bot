const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');

// Real queue, lyrics worker and player UI; only Discord voice, Discord messages and the network
// are replaced. An unhandled rejection anywhere fails the running test.
class FakeMachine extends EventEmitter {
  state = { status: 'idle' };
  move(state) {
    const old = this.state;
    this.state = state;
    this.emit('stateChange', old, state);
    if (old.status !== state.status) this.emit(state.status);
  }
}

const voicePath = require.resolve('@discordjs/voice');
const voice = require(voicePath);
const brokenFiles = new Set();
require.cache[voicePath].exports = {
  ...voice,
  joinVoiceChannel(joinConfig) {
    const connection = new FakeMachine();
    connection.joinConfig = joinConfig;
    connection.subscribe = () => {};
    connection.destroy = () => {};
    return connection;
  },
  createAudioPlayer() {
    const player = new FakeMachine();
    player.played = [];
    player.play = (resource) => {
      player.played.push(resource.filePath);
      player.move({ status: 'playing', resource });
    };
    player.stop = () => player.move({ status: 'idle' });
    return player;
  },
  createAudioResource(filePath) {
    if (brokenFiles.has(filePath)) throw new Error('unreadable audio');
    return { filePath, playbackDuration: 1000 };
  }
};

const {
  ensureSession,
  playNext,
  sessions,
  clearIdleDisconnectTimer
} = require('../src/core/sessionManager');
const { addTrackToCache, getTrackFromCache } = require('../src/core/musicIndex');
const { handleMessage } = require('../src/commands/commandHandler');
const { startPlaylistFeeder } = require('../src/core/playlist_feeder');
const { getDatabase } = require('../src/database/store');
const { stopSession } = require('../src/services/sessionControlService');
const { handlePlayerInteraction, requestPlayerUpdate } = require('../src/services/playerUiService');

const settle = async () => {
  for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve));
};
// Lyrics requests are spaced 250 ms apart; stay below the 3 s panel refresh.
const settleLyrics = async (t) => {
  for (let i = 0; i < 4; i++) {
    await settle();
    t.mock.timers.tick(250);
  }
  await settle();
};
const lyricsResponse = (body) => async () => ({ ok: true, status: 200, json: async () => body });

let guildNumber = 0;
function createPlayback({ edit } = {}) {
  const guildId = `resilience-${++guildNumber}`;
  const session = ensureSession(guildId, 'voice', {});
  const embeds = [];
  const message = {
    id: 'panel',
    channelId: 'text',
    async edit(payload) {
      await edit?.(payload);
      embeds.push(payload.embeds[0].toJSON());
      return message;
    }
  };
  session.playerMessage = message;
  session.lastChannel = { send: async () => message };
  return { guildId, session, embeds, message };
}

let warnings;
const originalFetch = global.fetch;
test.beforeEach((t) => {
  warnings = [];
  for (const method of ['warn', 'error']) {
    t.mock.method(console, method, (...args) => warnings.push(args));
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  global.fetch = lyricsResponse([]);
});
test.afterEach(async () => {
  for (const session of sessions.values()) {
    stopSession(session);
    clearIdleDisconnectTimer(session);
  }
  await settle();
  sessions.clear();
  brokenFiles.clear();
  global.fetch = originalFetch;
});

test('cached tracks with incomplete metadata play and keep refreshing their panel', async (t) => {
  const incomplete = [
    { title: '', artist: null },
    { title: '   ', artist: '  ', album: undefined, thumbnail: '', duration: null },
    { title: 'Only a title', artworkUrl: 'not a url', url: 'nonsense', duration: 'unknown' },
    { title: null, videoTitle: null, titleSan: 'From_file', lyrics: 'missing.ttml', url: null }
  ];
  for (const [index, metadata] of incomplete.entries()) {
    const { guildId, session, embeds } = createPlayback();
    const filePath = `/music/incomplete-${index}.webm`;
    const stored = addTrackToCache({
      id: `incomplete0${index}`,
      titleSan: '',
      filePath,
      ...metadata
    });
    session.queue.push({ ...stored, source: 'cache' });
    await playNext(guildId);
    await settleLyrics(t);
    // Unavailable lyrics are not shown; this periodic update used to end the process.
    assert.equal(session.lyricsEnabled, true);
    assert.equal(session.lyricsStatus, 'unavailable');
    session.playerUiSignature = null;
    const before = embeds.length;
    t.mock.timers.tick(3000);
    await settle();
    assert.equal(embeds.length, before + 1);
    assert.ok(embeds.at(-1).title.trim());
    assert.equal(embeds.at(-1).description, undefined);
    assert.deepEqual(session.player.played, [filePath]);
    assert.ok(session.playerUiTimer, 'the next refresh is scheduled');
  }
});

test('failed message edits do not stop later updates, the queue or playback', async (t) => {
  let failing = true;
  const { guildId, session, embeds } = createPlayback({
    edit: async () => {
      if (failing) throw new Error('Discord is down');
    }
  });
  session.lyricsEnabled = false;
  session.queue.push(
    { id: 'a', title: 'First', filePath: '/a.webm' },
    { id: 'b', title: 'Second', filePath: '/b.webm' }
  );
  await playNext(guildId);
  for (let i = 0; i < 3; i++) {
    await settle();
    t.mock.timers.tick(10000);
  }
  await settle();
  assert.equal(embeds.length, 0);
  const reports = warnings.filter(([text]) => text.startsWith('[Player UI]'));
  assert.equal(reports.length, 1, 'a persistent failure is reported once');
  assert.equal(reports[0][1].errorMessage, 'Discord is down');
  assert.equal(reports[0][1].trackId, 'a');

  failing = false;
  t.mock.timers.tick(10000);
  await settle();
  assert.equal(embeds.at(-1).title, 'First');
  session.player.stop();
  await settle();
  assert.equal(embeds.at(-1).title, 'Second');
  assert.deepEqual(session.player.played, ['/a.webm', '/b.webm']);
});

test('an exception while rendering is contained and the next track renders normally', async (t) => {
  const { guildId, session, embeds } = createPlayback();
  session.lyricsEnabled = false;
  const poisoned = { id: 'bad', title: 'Bad', filePath: '/bad.webm' };
  Object.defineProperty(poisoned, 'duration', {
    get() {
      // Only the panel reads the duration through this module.
      if (new Error().stack.includes('playerUiService')) throw new TypeError('render exploded');
      return null;
    }
  });
  session.queue.push(poisoned, { id: 'good', title: 'Good', filePath: '/good.webm' });
  await playNext(guildId);
  await settle();
  t.mock.timers.tick(3000);
  await settle();
  assert.equal(await requestPlayerUpdate(session, { force: true }), null);
  assert.equal(embeds.length, 0);
  assert.ok(session.playerUiTimer);
  assert.equal(session.player.state.status, 'playing');
  assert.ok(warnings.some(([, details]) => details?.errorMessage === 'render exploded'));

  session.player.stop();
  await settle();
  assert.equal(embeds.at(-1).title, 'Good');
  assert.equal(session.currentTrack.id, 'good');
});

test('lyrics failures are contained and lyrics work again on the following track', async (t) => {
  const { guildId, session, embeds } = createPlayback();
  session.queue.push(
    { id: 'lyrics-a', title: 'Lyrics outage', filePath: '/a.webm' },
    { id: 'lyrics-b', title: 'Lyrics restored', artist: 'Singer', filePath: '/b.webm' }
  );
  global.fetch = async () => {
    throw new Error('network down');
  };
  await playNext(guildId);
  await settleLyrics(t);
  assert.equal(session.lyricsStatus, 'failed');
  assert.equal(session.lyricsTask, null);
  assert.equal(session.player.state.status, 'playing');

  global.fetch = lyricsResponse([
    { trackName: 'Lyrics restored', artistName: 'Singer', syncedLyrics: '[00:00.50] Hello' }
  ]);
  session.player.stop();
  await settleLyrics(t);
  assert.equal(session.lyricsStatus, 'synced');
  assert.match(embeds.at(-1).description, /▶ \*\*Hello\*\*/);
});

test('an unexpected exception inside the lyrics worker is contained', async (t) => {
  const { guildId, session } = createPlayback();
  // Rejecting with no error object breaks code that assumes error.message exists.
  global.fetch = () => Promise.reject(null);
  session.lyricsInteraction = {
    followUp() {
      throw new Error('interaction expired');
    }
  };
  session.queue.push({ id: 'worker', title: 'Worker failure', filePath: '/w.webm' });
  await playNext(guildId);
  await settleLyrics(t);
  assert.equal(session.lyricsStatus, 'failed');
  assert.equal(session.player.state.status, 'playing');
  assert.ok(warnings.some(([text]) => text.startsWith('[Lyrics] Worker failed')));
});

test('unplayable tracks are skipped without losing the queue or repeating forever', async () => {
  const { guildId, session } = createPlayback();
  session.lyricsEnabled = false;
  brokenFiles.add('/broken.webm');
  const broken = { id: 'x', title: 'Broken', filePath: '/broken.webm' };
  const good = { id: 'y', title: 'Good', filePath: '/good.webm' };
  session.queue.push({ id: 'n', title: 'No file', filePath: null }, broken, good);
  await playNext(guildId);
  assert.deepEqual(session.player.played, ['/good.webm']);

  Object.assign(session, { looping: true, loopQueue: [good, broken], loopIndex: 0 });
  session.player.stop();
  await settle();
  assert.deepEqual(session.player.played, ['/good.webm', '/good.webm']);
  assert.deepEqual(session.loopQueue, [good]);

  Object.assign(session, { looping: false, loopQueue: [], currentTrack: null });
  Object.assign(session, { repeatCache: true, cachePool: [broken] });
  await playNext(guildId);
  assert.equal(session.currentTrack, null);
  assert.deepEqual(session.cachePool, []);
});

test('voice connection errors do not end the process', () => {
  const { session } = createPlayback();
  session.connection.emit('error', new Error('socket closed'));
  assert.ok(warnings.some(([text]) => text.startsWith('[Voice]')));
});

test('a failed playlist completion message is contained', async () => {
  const channel = { send: () => Promise.reject(new Error('Missing Access')) };
  startPlaylistFeeder('feeder', channel, [], () => {});
  await settle();
  assert.ok(warnings.some(([text]) => text.startsWith('[Playlist]')));
});

test('lyric offset buttons are harmless once playback has stopped', async () => {
  const { guildId, session } = createPlayback();
  const interaction = {
    customId: `music-player:${guildId}:offset-plus`,
    isButton: () => true,
    user: { id: 'user' },
    client: {
      guilds: {
        cache: new Map([
          [guildId, { members: { cache: new Map([['user', { voice: { channelId: 'voice' } }]]) } }]
        ])
      }
    },
    deferUpdate: async () => {}
  };
  session.currentTrack = null;
  assert.equal(await handlePlayerInteraction(interaction), true);
});

test('a cache hit is queued once when its status message cannot be sent', async () => {
  const { guildId, session } = createPlayback();
  session.lyricsEnabled = false;
  addTrackToCache({
    id: 'statusfail0',
    title: 'Zanzibar Moonlight',
    titleSan: 'Zanzibar_Moonlight',
    filePath: '/status.webm'
  });
  session.currentTrack = { id: 'current', title: 'Current', filePath: '/current.webm' };
  const replies = [];
  const channel = { id: 'voice', guild: { id: guildId } };
  await handleMessage(
    { guilds: { cache: new Map([[guildId, { voiceAdapterCreator: {} }]]) } },
    {
      content: 'p zanzibar moonlight',
      guild: { id: guildId },
      author: { id: 'user', username: 'User' },
      member: { voice: { channel } },
      channel: session.lastChannel,
      async reply(text) {
        replies.push(text);
        throw new Error('Missing Permissions');
      }
    }
  );
  assert.deepEqual(
    session.queue.map((track) => track.id),
    ['statusfail0']
  );
  assert.deepEqual(replies, ['Added to queue · Zanzibar Moonlight'], 'YouTube is not searched');
});

test('unreadable extra metadata does not make a cached track unavailable', () => {
  for (const extra of ['{broken', 'null', '[1]']) {
    addTrackToCache({ id: 'extrabroken', title: 'Kept', titleSan: 'Kept', filePath: '/kept.webm' });
    getDatabase()
      .prepare('UPDATE tracks SET extra = ? WHERE video_id = ?')
      .run(extra, 'extrabroken');
    const track = getTrackFromCache({ id: 'extrabroken' });
    assert.equal(track.title, 'Kept');
    assert.equal(track.filePath, '/kept.webm');
  }
});

test('the reported crash no longer terminates a real Node.js process', () => {
  const script = `
    const realSetTimeout = setTimeout;
    global.setTimeout = (callback, delay, ...args) =>
      realSetTimeout(callback, Math.min(delay, 5), ...args);
    const ui = require('./src/services/playerUiService');
    let edits = 0;
    const message = { id: 'm', async edit(payload) {
      payload.embeds[0].toJSON();
      if (++edits === 2) throw new Error('edit failed');
      return message;
    } };
    let position = 0;
    const resource = { get playbackDuration() { return (position += 1000); } };
    const session = { guildId: 'g', playbackGeneration: 1, queue: [], playerMessage: message,
      player: { state: { resource } },
      currentTrack: { title: 'No artist', duration: null },
      lyricsEnabled: true, lyricsStatus: 'loading' };
    // The lyrics worker reports missing lyrics once the panel is already refreshing.
    ui.startPlayerUi(session).then(() => (session.lyricsStatus = 'unavailable'));
    realSetTimeout(() => {
      ui.stopPlayerUiUpdater(session);
      console.log('alive', edits > 3);
    }, 300);
  `;
  const result = spawnSync(process.execPath, ['--require', './scripts/test-env.js', '-e', script], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8'
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /alive true/);
});
