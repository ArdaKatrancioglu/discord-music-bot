const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

// The real queue, play pipeline and commands; Discord, YouTube, yt-dlp and LRCLIB are replaced.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const override = (id, exports) => {
  const original = require(id);
  require.cache[require.resolve(id)].exports = { ...original, ...exports(original) };
};
async function until(condition, what = 'condition') {
  for (let i = 0; i < 300 && !condition(); i++) await sleep(5);
  assert.ok(condition(), `timed out waiting for ${what}`);
}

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
let players = 0;
override('@discordjs/voice', () => ({
  joinVoiceChannel(joinConfig) {
    return Object.assign(new FakeMachine('ready'), { joinConfig, subscribe() {}, destroy() {} });
  },
  createAudioPlayer() {
    players++;
    const player = new FakeMachine('idle');
    player.play = (resource) => {
      player.move({ status: 'buffering', resource });
      setTimeout(() => {
        if (player.state.resource === resource) player.move({ status: 'playing', resource });
      }, 2);
    };
    // Like the real player, which first sends some silence.
    player.stop = () => {
      const { resource } = player.state;
      setTimeout(() => {
        if (player.state.resource === resource) player.move({ status: 'idle' });
      }, 5);
    };
    player.pause = () => (player.move({ ...player.state, status: 'paused' }), true);
    player.unpause = () => (player.move({ ...player.state, status: 'playing' }), true);
    return player;
  },
  createAudioResource: () => ({ playbackDuration: 12500 })
}));

const gates = new Map();
function hold(key) {
  let release;
  gates.set(key, new Promise((resolve) => (release = resolve)));
  return () => {
    gates.delete(key);
    release();
  };
}
let searches = [];
let downloads = [];
let lyrics = [];
let failing = new Set();
let runningSearches = 0;
let mostSearches = 0;
const videoId = (name) => name.padEnd(11, '0');
const link = (name) => `https://www.youtube.com/watch?v=${videoId(name)}`;
// The song after "a" is "a+", then "a++".
override('../src/services/autoplayService', () => ({
  async findAutoplayCandidate(currentUrl) {
    const name = currentUrl.split('v=')[1].replace(/0+$/, '');
    searches.push(name);
    mostSearches = Math.max(mostSearches, ++runningSearches);
    await gates.get(`search:${name}`);
    runningSearches--;
    if (failing.has(`search:${name}`)) throw new Error('search failed');
    return { selected: { track: { webpage_url: link(`${name}_`), title: `${name}_` } } };
  }
}));
override('../src/core/youtubeMusicMetadata', ({ YouTubeMusicResolver }) => ({
  YouTubeMusicResolver: class extends YouTubeMusicResolver {
    async resolve() {
      return null;
    }
  }
}));
override('../src/core/youtubeMetadata', () => ({
  fetchMetadataWithFallback: async () => {
    throw new Error('nothing found');
  }
}));
const { getTrackFromCache, getTrackLyrics, musicDir } = require('../src/core/musicIndex');
override('../src/services/downloadService', () => ({
  async downloadTrack({ id, onMetadata }) {
    const name = id.replace(/0+$/, '');
    downloads.push(name);
    onMetadata({
      title: id,
      id: `Band - Song ${name}`,
      realTitle: `Band - Song ${name}`,
      url: link(name),
      duration: 200
    });
    await gates.get(`audio:${name}`);
    if (failing.has(`audio:${name}`)) throw { code: 1, attemptHistory: [] };
    const filePath = path.join(musicDir, `${id}_song.webm`);
    fs.writeFileSync(filePath, 'audio');
    return { filePath, attemptHistory: [] };
  }
}));
const ui = require('../src/services/playerUiService');
ui.startPlayerUi = async () => {};
ui.requestPlayerUpdate = async () => {};
global.fetch = async (url) => {
  const title = url.searchParams.get('track_name') || url.searchParams.get('q');
  lyrics.push(title);
  const song = {
    id: 7,
    trackName: title,
    artistName: 'Band',
    duration: 200,
    syncedLyrics: `[00:01.00]${title} one\n[00:30.00]${title} two`
  };
  return { ok: true, status: 200, json: async () => [song] };
};

const { handleMessage } = require('../src/commands/commandHandler');
const {
  sessions,
  clearIdleDisconnectTimer,
  disconnectIfChannelEmpty
} = require('../src/core/sessionManager');
const { stopSession } = require('../src/services/sessionControlService');

let guildNumber = 0;
let sent = [];
const client = { guilds: { cache: new Map() } };
function newGuild() {
  const guildId = `prefetch-${++guildNumber}`;
  client.guilds.cache.set(guildId, { voiceAdapterCreator: {} });
  return {
    guildId,
    get session() {
      return sessions.get(guildId);
    },
    get playing() {
      return this.session?.currentTrack?.id.replace(/0+$/, '');
    },
    get next() {
      return this.session?.autoplayNext;
    },
    say: (content) =>
      handleMessage(client, {
        content,
        guild: { id: guildId },
        channel: { send: async (text) => sent.push(text) },
        author: { id: guildId, username: 'U' },
        member: { voice: { channel: { id: 'v', guild: { id: guildId } } } },
        reply: async (text) => {
          sent.push(text);
          return { edit: async () => {}, delete: async () => {} };
        }
      }),
    // The song is over.
    end() {
      this.session.player.move({ status: 'idle' });
    }
  };
}
// Each test uses its own letter, because the library is shared.
async function playWithAutoplay(name) {
  const guild = newGuild();
  await guild.say(`p ${link(name)}`);
  await guild.say('ap');
  return guild;
}
const ready = (guild) => until(() => guild.next?.state === 'ready', 'the prepared track');

const unhandled = [];
process.on('unhandledRejection', (error) => unhandled.push(error));
let logs;
test.beforeEach((t) => {
  gates.clear();
  searches = [];
  downloads = [];
  lyrics = [];
  sent = [];
  logs = [];
  failing = new Set();
  mostSearches = 0;
  for (const method of ['warn', 'error']) t.mock.method(console, method, () => {});
  t.mock.method(console, 'log', (text) => logs.push(String(text)));
});
test.afterEach(async () => {
  delete process.env.PERF_LOGGING;
  for (const session of sessions.values()) stopSession(session);
  await sleep(20);
  for (const session of sessions.values()) clearIdleDisconnectTimer(session);
  assert.deepEqual(unhandled, []);
});

test('the next track is complete long before it is needed, and only one of them', async () => {
  const guild = await playWithAutoplay('a');
  await ready(guild);
  assert.equal(guild.playing, 'a');
  assert.deepEqual(guild.session.queue, [], 'it is not mixed with queued tracks');
  await until(() => getTrackLyrics(getTrackFromCache({ id: videoId('a_') }))?.lines.length);
  await sleep(30);
  assert.deepEqual(downloads, ['a', 'a_']);
  assert.deepEqual(searches, ['a'], 'a prepared track does not prepare its own successor');

  const [playersBefore, lyricsBefore] = [players, lyrics.length];
  guild.end();
  assert.equal(guild.playing, 'a_', 'it starts in the same moment');
  assert.ok(!sent.includes('Queue finished.'));
  await until(() => guild.session.lyricsLines, 'the lyrics');
  assert.equal(
    lyrics.slice(0, lyricsBefore).length,
    lyrics.length,
    'lyrics are not searched again'
  );
  await ready(guild);
  assert.deepEqual(downloads, ['a', 'a_', 'a__']);
  assert.equal(players, playersBefore);
});

test('manually queued tracks come first and make the prepared one obsolete', async () => {
  const guild = await playWithAutoplay('b');
  await ready(guild);
  await guild.say(`p ${link('bm')}`);
  const search = hold('search:bm');
  guild.end();
  assert.equal(guild.playing, 'bm');
  await until(() => searches.includes('bm'), 'a search as soon as the queue is empty');
  assert.equal(guild.next.reference.id, videoId('bm'));
  search();
  await ready(guild);
  guild.end();
  assert.equal(guild.playing, 'bm_');
  assert.ok(getTrackFromCache({ id: videoId('b_') }), 'the unused download stays in the library');
});

test('a track queued during the search prevents the download', async () => {
  const release = hold('search:c');
  const guild = await playWithAutoplay('c');
  await until(() => searches.length === 1);
  await guild.say(`p ${link('cm')}`);
  release();
  await sleep(30);
  assert.deepEqual(downloads, ['c', 'cm']);
  assert.equal(guild.next, null);
});

test('nothing is prepared while tracks are queued or autoplay is off', async () => {
  const guild = newGuild();
  await guild.say(`p ${link('d')}`);
  await sleep(20);
  assert.deepEqual(searches, []);
  await guild.say(`p ${link('dm')}`);
  await guild.say('ap');
  await sleep(20);
  assert.deepEqual(searches, []);
  guild.end();
  await until(() => searches.length === 1);
  assert.deepEqual(searches, ['dm']);
});

test('turning autoplay off discards the track, also while it downloads', async () => {
  const guild = await playWithAutoplay('e');
  await ready(guild);
  await guild.say('ap');
  assert.equal(guild.next, null);
  guild.end();
  assert.equal(guild.playing, undefined);

  const release = hold('audio:f_');
  const other = await playWithAutoplay('f');
  await until(() => downloads.includes('f_'));
  await other.say('ap');
  release();
  other.end();
  await sleep(30);
  assert.equal(other.playing, undefined);
});

test('a late result starts at once when the track has ended, but not after a stop', async () => {
  const release = hold('audio:g_');
  const guild = await playWithAutoplay('g');
  await until(() => downloads.includes('g_'));
  guild.end();
  assert.equal(guild.playing, undefined);
  release();
  await until(() => guild.playing === 'g_');

  const releaseStopped = hold('audio:h_');
  const stopped = await playWithAutoplay('h');
  await until(() => downloads.includes('h_'));
  await stopped.say('ss');
  releaseStopped();
  await sleep(40);
  assert.equal(stopped.playing, undefined);
  assert.deepEqual(stopped.session.queue, []);
});

test('skipping plays the prepared track, or waits for the one being prepared', async () => {
  const guild = await playWithAutoplay('i');
  await ready(guild);
  const release = hold('audio:i__');
  await guild.say('s');
  await until(() => guild.playing === 'i_');
  await until(() => downloads.includes('i__'));
  assert.ok(!sent.includes('Finding the next song…'));

  await guild.say('s');
  assert.ok(sent.includes('Finding the next song…'));
  await sleep(20);
  assert.equal(guild.playing, undefined);
  release();
  await until(() => guild.playing === 'i__');
  await ready(guild);
  assert.deepEqual(searches, ['i', 'i_', 'i__'], 'skipping never searches a second time');
  assert.deepEqual(guild.session.queue, []);
});

test('a result that arrives while the skipped track fades out starts only once', async () => {
  const release = hold('audio:j_');
  const guild = await playWithAutoplay('j');
  await until(() => downloads.includes('j_'));
  await guild.say('s');
  release();
  await until(() => guild.playing === 'j_');
  await sleep(30);
  assert.equal(guild.playing, 'j_');
  assert.deepEqual(downloads, ['j', 'j_', 'j__']);
});

test('"ap now" uses the song that is being prepared', async () => {
  const guild = await playWithAutoplay('k');
  await ready(guild);
  await guild.say('ap now');
  assert.deepEqual(
    guild.session.queue.map((track) => track.id),
    [videoId('k_')]
  );
  assert.deepEqual(searches, ['k']);
  assert.deepEqual(downloads, ['k', 'k_']);
  guild.end();
  assert.equal(guild.playing, 'k_');
});

test('leaving the voice channel discards late results', async () => {
  const release = hold('search:l');
  const guild = await playWithAutoplay('l');
  await until(() => searches.length === 1);
  const { session } = guild;
  await disconnectIfChannelEmpty(guild.guildId, {
    channels: { cache: new Map([['v', { members: { filter: () => ({ size: 0 }) } }]]) }
  });
  release();
  await sleep(30);
  assert.equal(guild.session, undefined);
  assert.equal(session.currentTrack, null);
  assert.deepEqual(downloads, ['l']);
});

test('a failed preparation leaves the song alone and is repeated once near its end', async () => {
  failing.add('search:m');
  const guild = await playWithAutoplay('m');
  await until(() => guild.next?.state === 'failed');
  assert.equal(guild.playing, 'm');
  assert.ok(guild.session.autoplayTimer, 'a second attempt is planned');
  assert.ok(!sent.some((text) => /Couldn’t/.test(text)));
  // Pausing and resuming is no reason for another attempt.
  guild.session.player.pause();
  guild.session.player.unpause();
  await sleep(20);
  assert.equal(searches.length, 1);

  // The second attempt, 60 seconds before the end.
  clearTimeout(guild.session.autoplayTimer);
  const { prepareAutoplay } = require('../src/services/autoplaySchedulerService');
  failing.clear();
  prepareAutoplay(guild.session, { isRetry: true });
  await ready(guild);
  guild.end();
  assert.equal(guild.playing, 'm_');

  failing.add('audio:n_');
  const other = await playWithAutoplay('n');
  await until(() => other.next?.state === 'failed');
  prepareAutoplay(other.session, { isRetry: true });
  await until(() => sent.some((text) => /Couldn’t continue autoplay/.test(text)));
  assert.equal(other.playing, 'n');
  other.end();
  await sleep(10);
  assert.equal(other.playing, undefined);
  assert.ok(sent.includes('Queue finished.'));
});

test('guilds prepare independently', async () => {
  const release = hold('search:o');
  const [slow, fast, off] = [newGuild(), newGuild(), newGuild()];
  await Promise.all([
    slow.say(`p ${link('o')}`),
    fast.say(`p ${link('q')}`),
    off.say(`p ${link('r')}`)
  ]);
  await Promise.all([slow.say('ap'), fast.say('ap')]);
  await ready(fast);
  assert.equal(slow.next.state, 'preparing');
  assert.equal(off.next, null);
  await fast.say('ap');
  release();
  await ready(slow);
  assert.equal(slow.next.track.id, videoId('o_'));
  assert.equal(fast.next, null);
});

test('searches of a guild never overlap when songs change quickly', async () => {
  const release = hold('search:t');
  const guild = await playWithAutoplay('t');
  await until(() => searches.length === 1);
  for (const name of ['u', 'v', 'w']) await guild.say(`p ${link(name)}`);
  for (const name of ['u', 'v', 'w']) {
    guild.end();
    assert.equal(guild.playing, name);
    await sleep(5);
  }
  release();
  await ready(guild);
  assert.deepEqual(searches, ['t', 'w']);
  assert.equal(mostSearches, 1);
});

test('performance logs describe the preparation and the transition', async () => {
  process.env.PERF_LOGGING = 'true';
  const lines = (stage) => logs.filter((line) => line.split(/\s+/)[1] === stage);
  const guild = await playWithAutoplay('x');
  await ready(guild);
  assert.match(lines('autoplay_discovery')[0], /[\d.]+ ms .*status=ok/);
  assert.match(lines('autoplay_prefetch')[0], /cache=miss ready_before_end=true/);
  guild.end();
  await until(() => lines('autoplay_transition').length === 1);
  assert.match(lines('autoplay_transition')[0], /[\d.]+ ms .*ready_before_end=true/);
  await ready(guild);
  await guild.say('ap');
  assert.match(lines('autoplay_invalidated')[0], /reason=disabled state=ready/);

  // The same song again: everything is in the library already.
  const again = await playWithAutoplay('x');
  await ready(again);
  assert.match(lines('autoplay_prefetch').at(-1), /cache=hit ready_before_end=true/);
  const late = hold('audio:y_');
  const slow = await playWithAutoplay('y');
  await until(() => downloads.includes('y_'));
  slow.end();
  late();
  await until(() => lines('autoplay_transition').length === 2);
  assert.match(lines('autoplay_transition')[1], /ready_before_end=false/);
});
