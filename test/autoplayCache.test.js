const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

// Autoplay with the real library, similarity graph, queue, play pipeline and commands. Discord,
// YouTube discovery and downloads are replaced.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const override = (id, exports) => {
  const original = require(id);
  require.cache[require.resolve(id)].exports = { ...original, ...exports };
};
async function until(condition, what) {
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
override('@discordjs/voice', {
  joinVoiceChannel: (joinConfig) =>
    Object.assign(new FakeMachine('ready'), { joinConfig, subscribe() {}, destroy() {} }),
  createAudioPlayer() {
    const player = new FakeMachine('idle');
    player.play = (resource) => {
      player.move({ status: 'buffering', resource });
      setTimeout(() => {
        if (player.state.resource === resource) player.move({ status: 'playing', resource });
      }, 1);
    };
    player.stop = () => {
      const { resource } = player.state;
      setTimeout(() => {
        if (player.state.resource === resource) player.move({ status: 'idle' });
      }, 2);
    };
    player.pause = () => (player.move({ ...player.state, status: 'paused' }), true);
    player.unpause = () => (player.move({ ...player.state, status: 'playing' }), true);
    return player;
  },
  createAudioResource: () => ({ playbackDuration: 0 })
});

const link = (id) => `https://www.youtube.com/watch?v=${id}`;
let searched = [];
let downloads = [];
override('../src/services/autoplayService', {
  async findAutoplayCandidate(url) {
    searched.push(url);
    const found = `external${String(searched.length).padStart(3, '0')}`;
    return { selected: { source: 'ytsearch', track: { webpage_url: link(found), title: found } } };
  }
});
const { YouTubeMusicResolver } = require('../src/core/youtubeMusicMetadata');
override('../src/core/youtubeMusicMetadata', {
  YouTubeMusicResolver: class extends YouTubeMusicResolver {
    async resolve() {
      return null;
    }
  }
});
override('../src/core/youtubeMetadata', {
  async fetchMetadataWithFallback() {
    throw new Error('nothing found');
  }
});
const {
  addTrackToCache,
  getTrackFromCache,
  getTrackKey,
  musicDir
} = require('../src/core/musicIndex');
const audioFile = (name) => {
  const filePath = path.join(musicDir, name);
  fs.writeFileSync(filePath, 'audio');
  return filePath;
};
override('../src/services/downloadService', {
  async downloadTrack({ id, onMetadata }) {
    downloads.push(id);
    onMetadata({ title: id, id, realTitle: id, url: link(id), duration: 200 });
    return { filePath: audioFile(`${id}_song.webm`), attemptHistory: [] };
  }
});
const ui = require('../src/services/playerUiService');
ui.startPlayerUi = async () => {};
ui.requestPlayerUpdate = async () => {};
global.fetch = async () => ({ ok: true, status: 200, json: async () => [] });

const { fitLibrary } = require('../scripts/clusters');
const { normalizeVector } = require('../src/core/embeddings');
const { MODEL, readSimilarityConfig } = require('../src/core/similarityConfig');
const { sampleBySimilarity } = require('../src/core/similaritySelection');
const { getDatabase } = require('../src/database/store');
const { EmbeddingRepository } = require('../src/database/embeddingRepository');
const { handleMessage } = require('../src/commands/commandHandler');
const embeddingService = require('../src/services/embeddingService');
const { findNextAutoplayTrack } = require('../src/services/autoplayRuntimeService');
const { sessions, clearIdleDisconnectTimer } = require('../src/core/sessionManager');
const { stopSession } = require('../src/services/sessionControlService');

const embeddings = new EmbeddingRepository(getDatabase(), MODEL);
// Two groups of songs that sound alike, "near" and "far", with nothing in common.
const vector = (group, n) =>
  normalizeVector(
    Array.from({ length: MODEL.dimensions }, (_, i) =>
      i < 640 === (group === 'near') ? 1 + 0.6 * Math.sin(i * (n + 1)) : 0
    )
  );
const addSong = (id, extra = {}) =>
  addTrackToCache({
    id,
    title: id,
    titleSan: id,
    url: link(id),
    duration: 200,
    filePath: audioFile(`${id}_song.webm`),
    ...extra
  });
const analyze = (track, group, n) => {
  embeddings.save(getTrackKey(track), vector(group, n), { sha256: 'x', size: 5, mtimeMs: 1 });
  embeddings.syncGraph(15);
};
const name = (group, n) => `${group}${String(n).padStart(11 - group.length, '0')}`;
const near = Array.from({ length: 10 }, (_, n) => addSong(name('near', n)));
const far = Array.from({ length: 30 }, (_, n) => addSong(name('far', n)));
near.forEach((track, n) => analyze(track, 'near', n));
far.forEach((track, n) => analyze(track, 'far', n));
fitLibrary(getDatabase(), { ...readSimilarityConfig({}), clusterCount: 2 });
const isNear = (track) => track?.id.startsWith('near');

let guildNumber = 0;
let sent = [];
const client = { guilds: { cache: new Map() } };
function newGuild() {
  const guildId = `cache-${++guildNumber}`;
  client.guilds.cache.set(guildId, { voiceAdapterCreator: {} });
  return {
    get session() {
      return sessions.get(guildId);
    },
    get playing() {
      return this.session?.currentTrack;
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
    end() {
      this.session.player.move({ status: 'idle' });
    }
  };
}
const prepared = (guild) =>
  until(() => guild.session.autoplayNext?.state === 'ready', 'the prepared track');

let logs;
// The structured autoplay lines of one kind.
const records = (kind) =>
  logs
    .filter((line) => line.startsWith(`[Autoplay] ${kind} {`))
    .map((line) => JSON.parse(line.slice(line.indexOf('{'))));

test.beforeEach((t) => {
  searched = [];
  downloads = [];
  sent = [];
  logs = [];
  for (const method of ['warn', 'error']) t.mock.method(console, method, () => {});
  t.mock.method(console, 'log', (text) => logs.push(String(text)));
});
test.afterEach(async () => {
  for (const session of sessions.values()) stopSession(session);
  await sleep(10);
  for (const session of sessions.values()) clearIdleDisconnectTimer(session);
});

// Library mode (`!cache`). A skip ends the song a little later, as in the real player.
// These tests come first, while the library only has the songs from above.
async function nextSong(guild, how) {
  const before = guild.playing;
  if (how === 'skip') await guild.say('s');
  else guild.end();
  await until(
    () =>
      guild.playing && guild.playing !== before && guild.session.player.state.status === 'playing',
    'the next song'
  );
  return guild.playing;
}

for (const how of ['skip', 'end']) {
  test(`library mode follows the graph after each ${how}, without autoplay`, async () => {
    const guild = newGuild();
    await guild.say('!cache');
    const first = guild.playing;
    await until(() => guild.session.player.state.status === 'playing', 'the first song');
    assert.equal(records('selection').at(-1).fallback_reason, 'no-reference');
    for (let i = 0; i < 4; i++) {
      const reference = guild.playing;
      const track = await nextSong(guild, how);
      assert.equal(isNear(track), isNear(first), `${reference.id} -> ${track.id}`);
      const selection = records('selection').at(-1);
      assert.equal(selection.mode, 'library');
      assert.equal(selection.source, 'similarity-graph');
      assert.equal(selection.reference_id, reference.id);
      assert.equal(selection.selected_id, track.id);
      assert.ok(selection.similarity >= 0.6);
      assert.equal(selection.cluster_bonus_applied, true);
      assert.equal(track.source, 'cache');
      assert.deepEqual(guild.session.queue, []);
      assert.equal(guild.session.repeatCache, true);
      assert.equal(guild.session.autoplay, false);
    }
    assert.equal(new Set(guild.session.playedTracks.map((track) => track.id)).size, 5);
    await until(() => records('playback').length === 5, 'the playback records');
    for (const { selected_id, played_id, audio_cache } of records('playback'))
      assert.deepEqual([selected_id, audio_cache], [played_id, 'hit']);
    assert.deepEqual([searched, downloads], [[], []]);
  });
}

test('the Library button starts the same mode', async (t) => {
  const { startCachePlayback } = require('../src/services/cacheService');
  const guild = newGuild();
  await guild.say(`p ${near[0].url}`);
  await guild.say('ss');
  await sleep(10);
  t.mock.method(Math, 'random', () => 0);
  await startCachePlayback(guild.session, guild.session.guildId);
  const first = guild.playing;
  assert.deepEqual(guild.session.queue, []);
  assert.equal(isNear(await nextSong(guild, 'skip')), isNear(first));
});

test('songs queued during library mode come first and become the reference', async () => {
  const guild = newGuild();
  await guild.say(`p ${near[0].url}`);
  await guild.say(`p ${near[1].url}`);
  await guild.say('!cache');
  assert.equal(guild.session.queue.length, 1, 'a queued song survives the start of the mode');
  await guild.say(`p ${far[0].url}`);
  assert.equal((await nextSong(guild, 'skip')).id, near[1].id);
  assert.equal((await nextSong(guild, 'end')).id, far[0].id);
  for (const how of ['skip', 'end', 'skip'])
    assert.ok(!isNear(await nextSong(guild, how)), 'continues from the queued song');
  assert.equal(guild.session.repeatCache, true);
  await guild.say('!cache off');
  guild.end();
  assert.equal(guild.playing, null);
  assert.ok(sent.includes('Queue finished.'));
});

test('autoplay follows the graph through cached songs', async () => {
  const guild = newGuild();
  await guild.say(`p ${near[0].url}`);
  assert.equal(guild.playing.source, 'cache');
  assert.equal(getTrackKey(guild.playing), getTrackKey(near[0]), 'it keeps its library ID');
  await guild.say('ap');
  for (let i = 0; i < 4; i++) {
    await prepared(guild);
    const { track } = guild.session.autoplayNext;
    guild.end();
    assert.equal(guild.playing, track, 'the chosen song is the one that plays');
    assert.ok(isNear(track), track.id);
    assert.equal(track.source, 'cache');
  }
  assert.deepEqual([searched, downloads], [[], []]);
});

test('turning autoplay on replaces the library mode', async () => {
  const guild = newGuild();
  await guild.say(`p ${near[0].url}`);
  await guild.say('!cache');
  await guild.say('ap');
  assert.equal(guild.session.autoplay, true);
  assert.equal(guild.session.repeatCache, false);
  assert.deepEqual(guild.session.queue, []);
  for (let i = 0; i < 4; i++) {
    await prepared(guild);
    guild.end();
    assert.ok(isNear(guild.playing), guild.playing.id);
  }
  // And the other way around.
  await guild.say('!cache');
  assert.equal(guild.session.autoplay, false);
  assert.equal(guild.session.autoplayNext, null);
});

test('queued songs outlast the library mode and come before autoplay', async () => {
  const guild = newGuild();
  await guild.say(`p ${near[0].url}`);
  await guild.say('!cache');
  await guild.say(`p ${near[5].url}`);
  await guild.say('!cache off');
  await guild.say('ap');
  assert.deepEqual(
    guild.session.queue.map((track) => track.id),
    [near[5].id],
    'only the song the user asked for is left'
  );
  assert.equal(guild.session.autoplayNext, null);
  guild.end();
  assert.equal(guild.playing.id, near[5].id);
  await prepared(guild);
  assert.equal(guild.session.autoplayNext.reference.id, near[5].id);
  guild.end();
  assert.ok(isNear(guild.playing));
});

test('a queued song comes before the prepared one, which is chosen again after it', async () => {
  const guild = newGuild();
  await guild.say(`p ${near[0].url}`);
  await guild.say('ap');
  await prepared(guild);
  await guild.say(`p ${far[0].url}`);
  guild.end();
  assert.equal(guild.playing.id, far[0].id);
  await prepared(guild);
  assert.ok(!isNear(guild.session.autoplayNext.track), 'the old choice does not come back');
  assert.equal(records('selection').at(-1).reference_id, far[0].id);
});

test('a new song uses the graph as soon as it has been analyzed', async () => {
  const id = 'freshsong01';
  const guild = newGuild();
  await guild.say(`p ${link(id)}`);
  assert.equal(guild.playing.source, 'download');
  await guild.say('ap');
  await prepared(guild);
  assert.equal(searched.length, 1, 'YouTube is searched while there is no embedding');
  assert.equal(records('selection').at(-1).fallback_reason, 'reference-not-analyzed');

  const track = getTrackFromCache({ id });
  analyze(track, 'near', 50);
  embeddingService.reportAnalyzed(getTrackKey(track));
  await until(() => isNear(guild.session.autoplayNext?.track), 'a choice from the graph');
  guild.end();
  assert.ok(isNear(guild.playing));
  assert.equal(searched.length, 1);

  // A graph choice is not made a second time.
  await prepared(guild);
  const { autoplayNext } = guild.session;
  embeddingService.reportAnalyzed(getTrackKey(guild.playing));
  assert.equal(guild.session.autoplayNext, autoplayNext);
});

test('the search is kept when an analyzed song has no suitable neighbor', async () => {
  const id = 'lonelysong1';
  const guild = newGuild();
  await guild.say(`p ${link(id)}`);
  await guild.say('ap');
  await prepared(guild);
  const { track } = guild.session.autoplayNext;
  const key = getTrackKey(getTrackFromCache({ id }));
  const alone = new Float32Array(MODEL.dimensions).map((_, i) => (i % 2 ? 1 : -1));
  embeddings.save(key, normalizeVector(alone), { sha256: 'x', size: 5, mtimeMs: 1 });
  embeddings.syncGraph(15);
  embeddingService.reportAnalyzed(key);
  guild.end();
  assert.equal(guild.playing, track);
  assert.equal(searched.length, 1);
});

test('a chosen song plays from its file even when its stored ID is not a video ID', async (t) => {
  const reference = addSong('oddref00001');
  const odd = addSong('D9G1VOjN', { filePath: audioFile('D9G1VOjN_84_Cut.webm') });
  const only = (n) =>
    new Float32Array(MODEL.dimensions).map((_, i) => (i === 1000 ? 1 : i === n ? 0.5 : 0));
  // They only have each other: orthogonal enough to "near", and the "far" songs are excluded.
  for (const [track, n] of [
    [reference, 1001],
    [odd, 1002]
  ])
    embeddings.save(getTrackKey(track), normalizeVector(only(n)), {
      sha256: 'x',
      size: 5,
      mtimeMs: 1
    });
  embeddings.syncGraph(15);
  t.after(() => {
    getDatabase().prepare('DELETE FROM tracks WHERE video_id IN (?, ?)').run(reference.id, odd.id);
    embeddings.syncGraph(15);
  });
  const guild = newGuild();
  await guild.say(`p ${reference.url}`);
  await guild.say('ap');
  await prepared(guild);
  assert.equal(guild.session.autoplayNext.track.filePath, odd.filePath);
  assert.deepEqual([searched, downloads], [[], []]);
});

test('a song that could not be started is not the next reference', async () => {
  const guild = newGuild();
  await guild.say(`p ${near[0].url}`);
  guild.session.queue.push({ id: 'broken', title: 'broken', url: link('broken') });
  guild.end();
  assert.equal(guild.playing, null);
  assert.equal(guild.session.lastAutoplayReferenceTrack.id, near[0].id);
});

test('caching does not change which song is chosen', async (t) => {
  const choose = async (source, roll) => {
    t.mock.method(Math, 'random', () => roll);
    const next = await findNextAutoplayTrack({
      autoplay: true,
      queue: [],
      recentHistory: [],
      currentTrack: { ...near[0], source }
    });
    return [next.url, next.score];
  };
  const chosen = new Set();
  for (let roll = 0; roll < 1; roll += 0.05) {
    const cached = await choose('cache', roll);
    assert.deepEqual(cached, await choose('download', roll));
    assert.ok(cached[1] >= 0.6);
    chosen.add(cached[0]);
  }
  assert.ok(chosen.size > 1);
});

test('the defaults still are 15 neighbors, 0.60, 0.985 and a bonus of 10%', () => {
  const config = readSimilarityConfig({});
  assert.deepEqual(
    [config.neighborCount, config.minSimilarity, config.duplicateSimilarity, config.clusterBonus],
    [15, 0.6, 0.985, 0.1]
  );
  assert.deepEqual([config.clusterCount, config.model.dimensions], [5, 1280]);
  const same = [
    { similarity: 0.7, sameCluster: true },
    { similarity: 0.7, sameCluster: false }
  ];
  const { adjustedWeight, selectionWeight } = sampleBySimilarity(same, 0.05, () => 0, 0.1);
  assert.equal(adjustedWeight, 1.1);
  assert.equal(selectionWeight.toFixed(4), (1.1 / 2.1).toFixed(4));
});

test('the log tells the choice of a song from where its audio came from', async () => {
  const guild = newGuild();
  await guild.say(`p ${near[0].url}`);
  await guild.say('ap');
  await prepared(guild);
  const [selection] = records('selection');
  const { track } = guild.session.autoplayNext;
  assert.equal(selection.reference_id, near[0].id);
  assert.equal(selection.reference_key, getTrackKey(near[0]));
  assert.equal(selection.reference_title, near[0].title);
  assert.equal(selection.source, 'similarity-graph');
  assert.equal(selection.selected_id, track.id);
  assert.equal(selection.selected_title, track.title);
  assert.ok(selection.eligible_candidates > 1);
  assert.ok(selection.similarity >= 0.6);
  assert.equal(typeof selection.reference_cluster, 'number');
  assert.equal(
    selection.cluster_bonus_applied,
    selection.reference_cluster === selection.selected_cluster
  );
  assert.equal(selection.fallback_reason, null);
  assert.deepEqual(records('playback'), [], 'nothing was played yet');

  guild.end();
  await until(() => records('playback').length, 'the playback record');
  guild.session.player.pause();
  guild.session.player.unpause();
  assert.deepEqual(records('playback'), [
    {
      selected_id: track.id,
      played_id: track.id,
      title: track.title,
      source: 'similarity-graph',
      audio_cache: 'hit',
      prefetched: true,
      selection_reused: true
    }
  ]);

  // "ap now" takes over the choice that was made already.
  await prepared(guild);
  const { id } = guild.session.autoplayNext.track;
  const selections = records('selection').length;
  await guild.say('ap now');
  assert.equal(records('selection').length, selections);
  guild.end();
  await until(() => records('playback').length === 2, 'the second record');
  const { selected_id, played_id, prefetched, selection_reused } = records('playback')[1];
  assert.deepEqual([selected_id, played_id, prefetched, selection_reused], [id, id, false, true]);
});

test('without a graph choice the log has the reason for the search', async (t) => {
  const reason = async (currentTrack) => {
    await findNextAutoplayTrack({ autoplay: true, queue: [], recentHistory: [], currentTrack });
    return records('selection').at(-1).fallback_reason;
  };
  const url = link('nothing');
  assert.equal(await reason({ id: 'unknownsong', title: 'x', url }), 'reference-not-in-library');
  assert.equal(await reason(addSong('unanalyzed1')), 'reference-not-analyzed');
  const files = t.mock.method(fs, 'existsSync', () => false);
  assert.equal(await reason(near[0]), 'no-eligible-neighbor');
  files.mock.restore();
  t.mock.method(EmbeddingRepository.prototype, 'neighbors', () => {
    throw new Error('database disk image is malformed');
  });
  assert.equal(await reason(near[0]), 'similarity-error');
  process.env.MUSIC_SIMILARITY = 'false';
  t.after(() => delete process.env.MUSIC_SIMILARITY);
  assert.equal(await reason(near[0]), 'similarity-disabled');
  const { source, external_source, eligible_candidates } = records('selection').at(-1);
  assert.deepEqual(
    [source, external_source, eligible_candidates],
    ['external-search', 'ytsearch', 0]
  );
});

test('the player offers autoplay for cached songs, but not during a library shuffle', async () => {
  const guild = newGuild();
  await guild.say(`p ${near[0].url}`);
  const buttons = () =>
    JSON.stringify(ui.buildPlayerPayload(guild.session).components.map((row) => row.toJSON()));
  assert.equal(guild.playing.source, 'cache');
  assert.match(buttons(), /:autoplay/);
  await guild.say('!cache');
  assert.doesNotMatch(buttons(), /:autoplay/);
  await guild.say('ap');
  assert.match(buttons(), /:autoplay/);
});

test('the analysis queue reports usable embeddings and no failures', (t) => {
  const analyzed = [];
  const queue = new embeddingService.EmbeddingQueue({ onAnalyzed: (key) => analyzed.push(key) });
  t.after(() => queue.close());
  ['analyzed', 'current', 'failed', 'missing-file'].forEach((status, key) => {
    queue.current = { key };
    queue.finish({ status, details: { embedding_total_ms: 1 } });
  });
  assert.deepEqual(analyzed, [0, 1]);
});

test('without a neighbor library mode picks a random library song and never searches', async (t) => {
  t.after(() => delete process.env.MUSIC_SIMILARITY);
  const guild = newGuild();
  await guild.say(`p ${link('localfirst1')}`);
  downloads = [];
  await guild.say('!cache');
  const played = new Set([guild.playing.id]);
  for (const [how, reason] of [
    ['skip', 'reference-not-analyzed'],
    ['end', 'similarity-disabled'],
    ['skip', 'similarity-disabled']
  ]) {
    const track = await nextSong(guild, how);
    const selection = records('selection').at(-1);
    assert.equal(selection.source, 'library-random');
    assert.equal(selection.fallback_reason, reason);
    assert.equal(selection.selected_id, track.id);
    assert.ok(fs.existsSync(track.filePath));
    assert.ok(!played.has(track.id), 'recent songs are left out');
    played.add(track.id);
    process.env.MUSIC_SIMILARITY = 'false';
  }
  assert.deepEqual([searched, downloads], [[], []]);
});

test('the random choice obeys the same rules, and a single song repeats', () => {
  const { findRandomTrack } = require('../src/services/similarityService');
  const again = addSong('sameasnear1');
  analyze(again, 'near', 0);
  const long = addSong('toolong0001', { duration: 5000 });
  const gone = { ...near[3], id: 'gone', filePath: '/gone.webm' };
  const pick = (cachePool, reference, playedTracks = [reference]) =>
    findRandomTrack({ cachePool, playedTracks }, reference)?.id;
  for (let i = 0; i < 20; i++) {
    const pool = [near[0], again, long, gone, near[1], near[2]];
    assert.equal(pick(pool, near[0], [near[0], near[1]]), near[2].id);
  }
  assert.equal(pick([near[0], long], near[0]), long.id, 'better than a repetition');
  assert.equal(pick([near[0]], near[0]), near[0].id);
  assert.equal(pick([gone], near[0]), undefined);
});

test('library mode does not try a broken song forever', async () => {
  const guild = newGuild();
  await guild.say(`p ${near[0].url}`);
  await guild.say('!cache');
  const { player } = guild.session;
  const play = player.play;
  let attempts = 0;
  player.play = () => {
    attempts++;
    throw new Error('cannot play');
  };
  guild.end();
  await sleep(20);
  assert.equal(guild.playing, null);
  const library = require('../src/core/musicIndex').listAllCachedTracksUnique();
  assert.ok(attempts > 1 && attempts <= library.length, `${attempts} attempts`);
  player.play = play;
});
