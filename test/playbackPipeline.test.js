const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

// The real pipeline from the request to the player, with every external answer held back until a
// test releases it. Only Discord, YouTube, yt-dlp and LRCLIB are replaced.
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
override('@discordjs/voice', () => ({
  joinVoiceChannel(joinConfig) {
    const connection = new FakeMachine('ready');
    return Object.assign(connection, { joinConfig, subscribe() {}, destroy() {} });
  },
  createAudioPlayer() {
    const player = new FakeMachine('idle');
    player.play = (resource) => player.move({ status: 'playing', resource });
    player.stop = () => player.move({ status: 'idle' });
    return player;
  },
  // Every song is already 12.5 seconds in, which is within the second lyric line.
  createAudioResource: () => ({ playbackDuration: 12500 })
}));

// Song title -> video ID. Audio and lyrics answer immediately unless a gate exists for them.
const id = (title) => title.replace(/\W/g, '').padEnd(11, '0').slice(0, 11);
const gates = new Map();
function hold(key) {
  let release;
  const promise = new Promise((resolve) => (release = resolve));
  gates.set(key, promise);
  return () => {
    gates.delete(key);
    release();
  };
}
const broken = new Set();
// Song title -> 'missing' or 'offline'.
const lyricsProblems = new Map();
let fallback = null;
let lyricsRequests = [];
let lyricsUrls = [];
let abortedRequests = 0;

override('../src/core/youtubeMusicMetadata', ({ YouTubeMusicResolver }) => ({
  YouTubeMusicResolver: class extends YouTubeMusicResolver {
    async search(title) {
      return {
        reason: null,
        missing: [],
        track: {
          musicId: id(title),
          title,
          artist: 'Band',
          artists: [{ id: null, name: 'Band' }],
          album: 'Album',
          duration: 200
        }
      };
    }
    async resolve() {
      return null;
    }
  }
}));
override('../src/core/youtubeMetadata', () => ({
  fetchMetadataWithFallback: async () => {
    if (!fallback) throw new Error('nothing found');
    const metadata = {
      title: id(fallback),
      id: `Band - ${fallback}`,
      realTitle: `Band - ${fallback}`,
      url: `https://www.youtube.com/watch?v=${id(fallback)}`,
      duration: 200
    };
    return { metadata, usedCookieFallback: false };
  }
}));
override('../src/core/musicIndex', ({ addTrackToCache }) => ({
  addTrackToCache(track) {
    if (broken.has('library')) throw new Error('database is locked');
    return addTrackToCache(track);
  }
}));
const { getTrackFromCache, getTrackLyrics, musicDir } = require('../src/core/musicIndex');
override('../src/services/downloadService', () => ({
  async downloadTrack({ id: videoId, onRetry }) {
    await gates.get(`audio:${videoId}`);
    if (broken.has(videoId)) {
      await onRetry({ failedAttempt: {} });
      throw Object.assign(new Error('gone'), { code: 1 });
    }
    const filePath = path.join(musicDir, `${videoId}_song.webm`);
    fs.writeFileSync(filePath, 'audio');
    return { filePath, attemptHistory: [] };
  }
}));
const ui = require('../src/services/playerUiService');
ui.startPlayerUi = async () => {};
ui.requestPlayerUpdate = async () => {};
global.fetch = async (url, { signal }) => {
  const title = url.searchParams.get('track_name') || url.searchParams.get('q');
  lyricsRequests.push(title);
  lyricsUrls.push(url.href);
  const aborted = new Promise((_, reject) =>
    signal.addEventListener('abort', () => {
      abortedRequests++;
      reject(signal.reason);
    })
  );
  aborted.catch(() => {});
  await Promise.race([gates.get(`lyrics:${title}`), aborted]);
  const problem = lyricsProblems.get(title);
  if (problem === 'offline') throw new TypeError('fetch failed');
  if (problem === 'missing') return { ok: true, status: 200, json: async () => [] };
  const syncedLyrics = `[00:01.00]${title} one\n[00:10.00]${title} two\n[00:30.00]${title} three`;
  const song = { id: 7, trackName: title, artistName: 'Band', duration: 200, syncedLyrics };
  return { ok: true, status: 200, json: async () => [song] };
};

const { handlePlayRequest } = require('../src/services/playService');
const { sessions, clearIdleDisconnectTimer } = require('../src/core/sessionManager');
const { stopSession } = require('../src/services/sessionControlService');
const { disableLyrics, enableLyrics } = require('../src/services/lyricsService');

let guildNumber = 0;
const newGuild = () => `pipeline-${++guildNumber}`;
// `discord` decides how the text channel answers: it runs before every reply, edit and delete.
function play(guildId, title, discord = async () => {}) {
  const sent = [];
  const reply = {
    edit: async ({ content }) => {
      await discord();
      sent.push(content);
    },
    delete: async () => {
      await discord();
      sent.push('(deleted)');
    }
  };
  const done = handlePlayRequest(
    { guilds: { cache: new Map([[guildId, { voiceAdapterCreator: {} }]]) } },
    {
      guild: { id: guildId },
      channel: { send: async () => {} },
      author: { id: guildId, username: 'U' },
      member: { voice: { channel: { id: 'v', guild: { id: guildId } } } },
      reply: async (text) => {
        await discord();
        sent.push(text);
        return reply;
      }
    },
    title
  );
  return { done, sent };
}
// Lyrics of songs from earlier tests may still be loading, so requests are counted per song.
const requests = (...titles) =>
  titles.map((title) => lyricsRequests.filter((requested) => requested === title).length);
const current = (guildId) => sessions.get(guildId)?.currentTrack?.title;
const firstLine = (guildId) => sessions.get(guildId)?.lyricsLines?.[0].text;
const storedLine = (title) => {
  const track = getTrackFromCache({ id: id(title) });
  return track ? getTrackLyrics(track)?.lines[0].text : undefined;
};

const unhandled = [];
process.on('unhandledRejection', (error) => unhandled.push(error));
test.beforeEach((t) => {
  broken.clear();
  lyricsProblems.clear();
  fallback = null;
  lyricsRequests = [];
  lyricsUrls = [];
  abortedRequests = 0;
  for (const method of ['warn', 'error']) t.mock.method(console, method, () => {});
});
test.afterEach(async () => {
  for (const session of sessions.values()) stopSession(session);
  await sleep(10);
  // Pending two-minute disconnect timers would keep the test process alive.
  for (const session of sessions.values()) clearIdleDisconnectTimer(session);
  assert.deepEqual(unhandled, []);
});

test('playback does not wait for Discord, and late answers cannot show an outdated status', async () => {
  const guild = newGuild();
  const release = hold('discord');
  const { done, sent } = play(guild, 'Slow Status', () => gates.get('discord'));
  await done;
  assert.equal(current(guild), 'Slow Status');
  assert.deepEqual(sent, []);
  release();
  await until(() => sent.length === 2, 'the status message to be cleaned up');
  await sleep(10);
  assert.deepEqual(sent, ['Finding the track…', '(deleted)'], 'the outdated edit is never sent');
});

test('a queued request shows its final status last, in one edit', async () => {
  const guild = newGuild();
  await play(guild, 'Playing Already').done;
  const release = hold('discord');
  const { done, sent } = play(guild, 'Queued Behind', () => gates.get('discord'));
  await done;
  release();
  await until(() => sent.length === 2);
  assert.equal(sent[0], 'Finding the track…');
  assert.match(sent[1], /^Added to queue · .*Queued Behind/);
});

test('a failing text channel changes nothing about playback', async () => {
  const guild = newGuild();
  await play(guild, 'No Permission', async () => {
    throw new Error('Missing Permissions');
  }).done;
  assert.equal(current(guild), 'No Permission');
});

test('lyrics found before the audio wait in memory until the track is stored', async () => {
  const guild = newGuild();
  const release = hold(`audio:${id('Early Lyrics')}`);
  const { done } = play(guild, 'Early Lyrics');
  await until(() => requests('Early Lyrics')[0] === 1, 'the lyrics request');
  await sleep(20);
  assert.equal(getTrackFromCache({ id: id('Early Lyrics') }), null);
  assert.equal(firstLine(guild), undefined);
  release();
  await done;
  await until(() => firstLine(guild), 'lyrics on the player');
  assert.equal(firstLine(guild), 'Early Lyrics one');
  assert.equal(sessions.get(guild).currentLyricIndex, 1, 'starts at the playback position');
  assert.equal(storedLine('Early Lyrics'), 'Early Lyrics one');
  assert.deepEqual(requests('Early Lyrics'), [1], 'the player does not search again');

  // Stored lyrics are reused without any request.
  stopSession(sessions.get(guild));
  await play(guild, 'Early Lyrics').done;
  await until(() => firstLine(guild));
  assert.deepEqual(requests('Early Lyrics'), [1]);
});

test('playback starts without lyrics and receives them at the current position', async () => {
  const guild = newGuild();
  const release = hold('lyrics:Late Lyrics');
  await play(guild, 'Late Lyrics').done;
  assert.equal(current(guild), 'Late Lyrics');
  await until(() => requests('Late Lyrics')[0] === 1);
  assert.equal(sessions.get(guild).lyricsStatus, 'loading');
  assert.equal(storedLine('Late Lyrics'), undefined);
  release();
  await until(() => firstLine(guild));
  assert.equal(sessions.get(guild).currentLyricIndex, 1);
  assert.equal(storedLine('Late Lyrics'), 'Late Lyrics one');
  assert.deepEqual(requests('Late Lyrics'), [1]);
});

test('lyrics that arrive after a skip are stored but never shown on the next track', async () => {
  const guild = newGuild();
  const release = hold('lyrics:Skipped Song');
  await play(guild, 'Skipped Song').done;
  await until(() => requests('Skipped Song')[0] === 1);
  await play(guild, 'Following Song').done;
  sessions.get(guild).player.stop();
  assert.equal(current(guild), 'Following Song');
  release();
  await until(() => firstLine(guild));
  assert.equal(firstLine(guild), 'Following Song one');
  assert.equal(storedLine('Skipped Song'), 'Skipped Song one');
  assert.equal(storedLine('Following Song'), 'Following Song one');
});

test('a failed download discards its lyrics, also while they are still loading', async () => {
  for (const [title, lyricsHeld] of [
    ['Failing One', false],
    ['Failing Two', true]
  ]) {
    const guild = newGuild();
    broken.add(id(title));
    const releaseAudio = hold(`audio:${id(title)}`);
    if (lyricsHeld) hold(`lyrics:${title}`);
    const { done, sent } = play(guild, title);
    await until(() => lyricsRequests.includes(title));
    await sleep(20);
    releaseAudio();
    await done;
    await sleep(20);
    assert.equal(getTrackFromCache({ id: id(title) }), null);
    assert.equal(abortedRequests, lyricsHeld ? 1 : 0);
    assert.match(sent.at(-1), /Couldn’t find/);
  }
});

test('a fallback to another video gets lyrics for that video only', async () => {
  const guild = newGuild();
  broken.add(id('Wanted Song'));
  fallback = 'Other Upload';
  const releaseAudio = hold(`audio:${id('Wanted Song')}`);
  hold('lyrics:Wanted Song');
  const { done } = play(guild, 'Wanted Song');
  await until(() => requests('Wanted Song')[0] === 1);
  releaseAudio();
  await done;
  await until(() => firstLine(guild));
  assert.equal(sessions.get(guild).currentTrack.id, id('Other Upload'));
  assert.equal(firstLine(guild), 'Other Upload one');
  assert.equal(storedLine('Other Upload'), 'Other Upload one');
  assert.deepEqual(requests('Wanted Song', 'Other Upload'), [1, 1]);
  assert.equal(abortedRequests, 1);
});

test('lyrics are not stored when the track itself could not be', async () => {
  const guild = newGuild();
  broken.add('library');
  const { done, sent } = play(guild, 'Locked Database');
  await done;
  await sleep(50);
  broken.clear();
  assert.equal(getTrackFromCache({ id: id('Locked Database') }), null);
  assert.equal(firstLine(guild), undefined);
  await until(() => /Couldn’t/.test(sent.at(-1)));
  const { getDatabase } = require('../src/database/store');
  const orphans = getDatabase().prepare(
    'SELECT count(*) AS n FROM track_lyrics WHERE track_id NOT IN (SELECT id FROM tracks)'
  );
  assert.equal(orphans.get().n, 0);
});

test('concurrent requests share a search but keep their own lyrics', async () => {
  const [first, second, other] = [newGuild(), newGuild(), newGuild()];
  const release = hold('lyrics:Shared Song');
  const plays = [play(first, 'Shared Song'), play(second, 'Shared Song'), play(other, 'Solo')];
  await Promise.all(plays.map(({ done }) => done));
  await until(() => requests('Shared Song')[0] === 1);
  // One of the two leaves; the other still receives the shared result.
  stopSession(sessions.get(first));
  release();
  await until(() => firstLine(second) && firstLine(other));
  assert.equal(firstLine(first), undefined);
  assert.equal(firstLine(second), 'Shared Song one');
  assert.equal(firstLine(other), 'Solo one');
  assert.deepEqual(requests('Shared Song', 'Solo'), [1, 1]);
  assert.equal(abortedRequests, 0);
});

// What the player panel shows of the lyrics: the active line, or undefined.
const shownLine = (guildId) =>
  ui
    .buildPlayerPayload(sessions.get(guildId))
    .embeds[0].toJSON()
    .description?.match(/▶ \*\*(.+)\*\*/)?.[1];
const status = (guildId) => sessions.get(guildId).lyricsStatus;
const nextTrack = (guildId) => sessions.get(guildId).player.stop();

test('a song without lyrics affects neither the setting nor the following songs', async () => {
  const guild = newGuild();
  const titles = ['Has Lyrics', 'No Lyrics Here', 'Lyrics Again'];
  lyricsProblems.set('No Lyrics Here', 'missing').set('Band - No Lyrics Here', 'missing');
  for (const title of titles) await play(guild, title).done;

  await until(() => status(guild) === 'synced');
  assert.equal(shownLine(guild), 'Has Lyrics two');
  nextTrack(guild);
  assert.equal(current(guild), 'No Lyrics Here');
  assert.equal(sessions.get(guild).lyricsLines, null, 'the previous lyrics are gone at once');
  await until(() => status(guild) === 'unavailable');
  assert.equal(sessions.get(guild).lyricsEnabled, true);
  assert.equal(shownLine(guild), undefined);
  assert.equal(storedLine('No Lyrics Here'), undefined);
  nextTrack(guild);
  await until(() => status(guild) === 'synced');
  assert.equal(shownLine(guild), 'Lyrics Again two');
  // Several search variants were tried for the missing one, but none of them twice.
  assert.equal(new Set(lyricsUrls).size, lyricsUrls.length);
});

test('an LRCLIB outage keeps lyrics enabled, and they return once it is over', async () => {
  const guild = newGuild();
  lyricsProblems.set('During Outage', 'offline');
  await play(guild, 'During Outage').done;
  await until(() => status(guild) === 'failed');
  assert.equal(sessions.get(guild).lyricsEnabled, true);
  assert.equal(shownLine(guild), undefined);

  // The next song, and the same song later, are found: failures are not remembered as missing.
  lyricsProblems.clear();
  await play(guild, 'After Outage').done;
  await play(guild, 'During Outage').done;
  nextTrack(guild);
  await until(() => shownLine(guild) === 'After Outage two');
  nextTrack(guild);
  await until(() => shownLine(guild) === 'During Outage two');
  assert.equal(storedLine('During Outage'), 'During Outage one');
});

test('late lyrics never appear on a following song that has none', async () => {
  const guild = newGuild();
  lyricsProblems.set('Silent Next', 'missing').set('Band - Silent Next', 'missing');
  const release = hold('lyrics:Late For Previous');
  await play(guild, 'Late For Previous').done;
  await until(() => requests('Late For Previous')[0] === 1);
  await play(guild, 'Silent Next').done;
  nextTrack(guild);
  release();
  await until(() => status(guild) === 'unavailable');
  assert.equal(current(guild), 'Silent Next');
  assert.equal(sessions.get(guild).lyricsLines, null);
  assert.equal(storedLine('Late For Previous'), 'Late For Previous one');
});

test('turning lyrics off and on while they load is respected without a second search', async () => {
  const guild = newGuild();
  const release = hold('lyrics:Toggled Song');
  await play(guild, 'Toggled Song').done;
  await until(() => requests('Toggled Song')[0] === 1);
  const session = sessions.get(guild);
  disableLyrics(session);
  await sleep(10);
  assert.equal(shownLine(guild), undefined);
  enableLyrics(session, null);
  release();
  await until(() => shownLine(guild) === 'Toggled Song two');
  assert.deepEqual(requests('Toggled Song'), [1]);

  // Off stays off: for lyrics that arrive afterwards, and for the next song.
  const releaseNext = hold('lyrics:Turned Off');
  await play(guild, 'Turned Off').done;
  nextTrack(guild);
  await until(() => requests('Turned Off')[0] === 1);
  disableLyrics(session);
  releaseNext();
  await until(() => storedLine('Turned Off'));
  await play(guild, 'Still Off').done;
  nextTrack(guild);
  await sleep(300);
  assert.equal(current(guild), 'Still Off');
  assert.equal(session.lyricsEnabled, false);
  assert.equal(session.lyricsLines, null);
  assert.deepEqual(requests('Still Off'), [0], 'nothing is searched while lyrics are off');
  enableLyrics(session, null);
  await until(() => shownLine(guild) === 'Still Off two');
});

test('guilds keep their own lyrics setting and state', async () => {
  const [missing, off, synced] = [newGuild(), newGuild(), newGuild()];
  lyricsProblems.set('Guild Without', 'missing').set('Band - Guild Without', 'missing');
  await Promise.all([
    play(missing, 'Guild Without').done,
    play(off, 'Guild Off').done,
    play(synced, 'Guild Synced').done
  ]);
  disableLyrics(sessions.get(off));
  await until(() => status(missing) === 'unavailable' && status(synced) === 'synced');
  assert.deepEqual(
    [missing, off, synced].map((guild) => sessions.get(guild).lyricsEnabled),
    [true, false, true]
  );
  assert.deepEqual([missing, off, synced].map(shownLine), [
    undefined,
    undefined,
    'Guild Synced two'
  ]);
});
