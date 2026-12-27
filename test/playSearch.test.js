const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The real play service and library; only providers, downloads and voice are replaced.
const override = (id, exports) => {
  const original = require(id);
  require.cache[require.resolve(id)].exports = { ...original, ...exports };
};
const calls = [];
let music;
let youtube;
let brokenDownloads = [];
let providerLimit = false;
let describes = true;
const { YouTubeMusicResolver } = require('../src/core/youtubeMusicMetadata');
override('../src/core/youtubeMusicMetadata', {
  YouTubeMusicResolver: class extends YouTubeMusicResolver {
    async search(query) {
      calls.push(`music:${query}`);
      return music;
    }
    async resolve({ id }) {
      calls.push(`resolve:${id}`);
      if (id === 'lookupfails') throw new Error('corrupt cache row');
      return null;
    }
  }
});
override('../src/core/youtubeMetadata', {
  fetchMetadataWithFallback: async (input) => {
    calls.push(`youtube:${input}`);
    if (!youtube) throw new Error('nothing found');
    return { metadata: youtube, usedCookieFallback: false };
  }
});
const { getTrackFromCache, musicDir } = require('../src/core/musicIndex');
override('../src/services/downloadService', {
  downloadTrack: async ({ id, url, onMetadata }) => {
    // Long enough for an unhandled rejection to end the process.
    await new Promise((resolve) => setTimeout(resolve, 5));
    calls.push(`download:${id}`);
    assert.ok(url.endsWith(id));
    if (onMetadata) {
      if (!describes) throw { code: 1, withoutMetadata: true, providerLimit, attemptHistory: [] };
      onMetadata(youtube);
    }
    if (brokenDownloads.includes(id)) 
      throw Object.assign(new Error('gone'), { code: 1, providerLimit });
    const filePath = path.join(musicDir, `${id}_song.webm`);
    fs.writeFileSync(filePath, 'audio');
    return { filePath, attemptHistory: [] };
  }
});
override('../src/services/playlistService', {
  detectIfPlaylist: async () => {
    calls.push('playlist-check');
    return false;
  },
  handlePlaylist: async () => calls.push('playlist')
});
const queued = [];
override('../src/services/cacheService', {
  queueTrackIntoSession: (_session, _guild, track) => {
    queued.push(track);
    return { startedImmediately: false };
  }
});
override('../src/core/sessionManager', { ensureSession: () => ({ downloadGeneration: 0 }) });
const { handlePlayRequest } = require('../src/services/playService');

const ARTIST_ID = 'UCQm-Fc8TAF3c1hJffBPjxgw';
const songOf = (musicId, title) => ({
  reason: null,
  missing: [],
  track: {
    musicId,
    title,
    artist: 'Tarkan',
    artists: [{ id: ARTIST_ID, name: 'Tarkan' }],
    album: 'Album',
    albumId: 'MPREb_x',
    year: null,
    artworkUrl: 'https://a.example/cover.jpg',
    duration: 200
  }
});
const video = (id, title) => ({
  title: id,
  id: title,
  realTitle: title,
  url: `https://www.youtube.com/watch?v=${id}`,
  duration: 210
});
async function play(query, user = query) {
  calls.length = queued.length = 0;
  const replies = [];
  const record = (text) => {
    replies.push(text);
    return { edit: async ({ content }) => record(content), delete: async () => {} };
  };
  await handlePlayRequest(
    { guilds: { cache: new Map([['g', {}]]) } },
    {
      guild: { id: 'g' },
      author: { id: user, username: 'U' },
      member: { voice: { channel: { id: 'v', guild: { id: 'g' } } } },
      reply: async (text) => record(text)
    },
    query
  );
  return { calls: [...calls], track: queued[0], replies };
}

test.beforeEach((t) => {
  brokenDownloads = [];
  providerLimit = false;
  describes = true;
  youtube = null;
  t.mock.method(console, 'error', () => {});
});

test('a text request plays the YouTube Music song without further lookups', async () => {
  music = songOf('musicsong01', 'Zebra Parade');
  const { calls: made, track, replies } = await play('tarkan zebra parade');
  assert.deepEqual(made, ['music:tarkan zebra parade', 'download:musicsong01']);
  assert.equal(track.url, 'https://www.youtube.com/watch?v=musicsong01');
  assert.match(replies.at(-1), /\[Tarkan\]\(<https:\/\/music\.youtube\.com\/channel\/UCQm/);
  const stored = getTrackFromCache({ id: 'musicsong01' });
  assert.deepEqual(
    [
      stored.title,
      stored.artist,
      stored.album,
      stored.albumId,
      stored.musicId,
      stored.metadataSource,
      stored.duration
    ],
    ['Zebra Parade', 'Tarkan', 'Album', 'MPREb_x', 'musicsong01', 'youtube-music', 200]
  );
  assert.equal(stored.artists[0].id, ARTIST_ID);
  assert.ok(stored.titleSan);
});

test('the local library answers before any provider', async () => {
  const { calls: made, track } = await play('tarkan zebra parade', 'another user');
  assert.deepEqual(made, []);
  assert.equal(track.id, 'musicsong01');
});

test('repeating a successful request never falls back to regular YouTube', async () => {
  for (let i = 0; i < 2; i++) {
    const { calls: made, track } = await play('tarkan zebra parade', 'repeater');
    assert.deepEqual(made, []);
    assert.equal(track.id, 'musicsong01');
  }
  // Even if the library search misses, YouTube Music answers again and its ID finds the file.
  music = songOf('musicsong01', 'Zebra Parade');
  for (let i = 0; i < 2; i++) {
    const { calls: made, track } = await play('qzxw unindexed words', 'repeater');
    assert.deepEqual(made, ['music:qzxw unindexed words']);
    assert.equal(track.id, 'musicsong01');
  }
});

test('a failing metadata lookup neither crashes the bot nor stops the song', async (t) => {
  t.mock.method(console, 'warn', () => {});
  youtube = video('lookupfails', 'Lookup fails');
  const { track } = await play('https://youtu.be/lookupfails');
  assert.equal(track.id, 'lookupfails');
});

test('regular YouTube is used for every fallback reason', async () => {
  let number = 0;
  for (const reason of [
    'no-results',
    'no-match',
    'version-unavailable',
    'provider-blocked',
    'provider-error',
    'timeout'
  ]) {
    music = { track: null, reason, missing: null };
    const id = `fallback00${++number}`;
    youtube = video(id, `Quokka ${reason} ${number}`);
    const { calls: made, track } = await play(`unheard ${number} qx${number}zv`);
    assert.deepEqual(
      made.map((call) => call.split(':')[0]),
      ['music', 'youtube', 'resolve', 'download'],
      reason
    );
    assert.equal(track.id, id);
  }
});

test('a song that cannot be downloaded falls back once', async () => {
  music = songOf('brokensong1', 'Walrus Serenade');
  youtube = video('walrusvideo', 'Tarkan - Walrus Serenade');
  brokenDownloads = ['brokensong1'];
  const { calls: made, track } = await play('walrus serenade');
  assert.deepEqual(
    made.filter((call) => !call.startsWith('resolve')),
    [
      'music:walrus serenade',
      'download:brokensong1',
      'youtube:ytsearch1:walrus serenade',
      'download:walrusvideo'
    ]
  );
  assert.equal(track.id, 'walrusvideo');

  music = songOf('brokensong2', 'Gibbon Sonata');
  youtube = video('gibbonvideo', 'Tarkan - Gibbon Sonata');
  brokenDownloads = ['brokensong2', 'gibbonvideo'];
  const failed = await play('gibbon sonata');
  assert.equal(failed.track, undefined);
  assert.equal(failed.replies.filter((text) => /Couldn’t/.test(text)).length, 1);
});

test('no other upload is searched for while YouTube limits requests', async () => {
  music = songOf('limitedsong', 'Ocelot Waltz');
  youtube = video('ocelotvideo', 'Tarkan - Ocelot Waltz');
  brokenDownloads = ['limitedsong'];
  providerLimit = true;
  const { calls: made, track, replies } = await play('ocelot waltz');
  assert.deepEqual(made, ['music:ocelot waltz', 'download:limitedsong']);
  assert.equal(track, undefined);
  assert.match(replies.at(-1), /Couldn’t play/);
});

test('links bypass search and keep the exact video', async () => {
  music = songOf('studiosong1', 'Studio');
  const id = 'linkedvid';
  const forms = [
    (v) => `https://www.youtube.com/watch?v=${v}`,
    (v) => `https://music.youtube.com/watch?v=${v}&si=x`,
    (v) => `youtu.be/${v}`,
    (v) => `youtube.com/shorts/${v}`,
    (v) => `music.youtube.com/watch?v=${v}`
  ];
  for (const [index, form] of forms.entries()) {
    const videoId = `${id}0${index}`;
    youtube = video(videoId, `Linked upload ${index}`);
    const { calls: made, track } = await play(form(videoId));
    assert.ok(!made.some((call) => call.startsWith('music:')), form(videoId));
    // One yt-dlp run, which also describes the video.
    assert.deepEqual(made, [`download:${videoId}`, `resolve:${videoId}`]);
    assert.equal(track.id, videoId);
    const again = await play(form(videoId));
    assert.deepEqual(again.calls, []);
  }
});

test('a link whose download reports no metadata is looked up separately', async () => {
  describes = false;
  youtube = video('separate001', 'Separate lookup');
  const { calls: made, track } = await play('https://youtu.be/separate001');
  assert.deepEqual(made, [
    'download:separate001',
    'youtube:https://youtu.be/separate001',
    'resolve:separate001',
    'download:separate001'
  ]);
  assert.equal(track.id, 'separate001');

  // YouTube limits requests, so no further ones are made.
  providerLimit = true;
  const limited = await play('https://youtu.be/separate002');
  assert.deepEqual(limited.calls, ['download:separate002']);
  assert.match(limited.replies.at(-1), /Couldn’t play/);
});

test('only links that do not show their type are checked for being a playlist', async () => {
  youtube = video('listedvideo', 'Listed');
  const list = 'PL1234567890abcdef';
  const pure = await play(`https://www.youtube.com/playlist?list=${list}`);
  assert.deepEqual(pure.calls, ['playlist']);
  const both = await play(`https://www.youtube.com/watch?v=listedvideo&list=${list}`);
  assert.deepEqual(both.calls, ['playlist-check', 'download:listedvideo', 'resolve:listedvideo']);
  assert.equal(both.track.id, 'listedvideo');
});
