// Single-track downloads from the Discord message to the bytes of the ZIP. Only Discord, the
// yt-dlp and ffmpeg processes and YouTube Music are replaced (see scripts/download-harness.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

delete process.env.PERF_LOGGING;
const harness = require('../scripts/download-harness');
const { scheduler } = require('../src/services/trackAcquisitionService');
const { getAnalyticsSnapshot } = require('../src/services/analyticsService');
const { createUser, videos, songs, songDetails, searches, runs, request, readZip } = harness;

let logs = [];
test.before(async () => {
  scheduler.minIntervalMs = 1;
  scheduler.retryBaseMs = 1;
  await harness.start();
});
test.after(() => harness.stop());
test.beforeEach((t) => {
  logs = [];
  runs.length = 0;
  for (const method of ['log', 'warn', 'error'])
    t.mock.method(console, method, (...args) => logs.push(args.join(' ')));
});

const song = (id, title, artist) => ({
  musicId: id,
  title,
  artist,
  artists: [{ id: null, name: artist }],
  album: 'Album',
  artworkUrl: 'https://img.example.com/cover.jpg',
  duration: 180
});
const headerName = ({ headers }) =>
  decodeURIComponent(headers['content-disposition'].split('UTF-8\'\'')[1]);
const downloads = () => runs.filter(({ kind }) => kind === 'download');
const recordsOf = (id) => harness.listAllCachedTracksUnique().filter((track) => track.id === id);

test('a library song: embed, archive name, entry name and audio, with PERF_LOGGING unset', async () => {
  assert.equal(process.env.PERF_LOGGING, undefined);
  await harness.addLibraryTrack({
    id: 'heavenheave',
    title: 'Heaven',
    artist: 'INNA',
    ext: 'webm',
    size: 300_000,
    artworkUrl: 'https://img.example.com/heaven.jpg'
  });
  const user = createUser();
  await user.say('download heaven');
  const result = await user.result();

  assert.equal(result.title, 'Download ready');
  assert.equal(result.description, '**Heaven**\n*INNA*');
  assert.deepEqual(result.fields, {
    Source: 'Local Library',
    Tracks: '1',
    Size: '293.2 KB',
    Filename: 'INNA - Heaven.zip',
    'Link expires': '10 minutes'
  });
  assert.equal(result.thumbnail, 'https://img.example.com/heaven.jpg');
  assert.equal(result.button.label, 'Download ZIP');
  assert.match(result.button.url, /^https:\/\/music\.example\.com\/download\/[\w-]{43}$/);
  assert.doesNotMatch(result.text, /request|limit|\bZIP format|music-download-|[\\/]music[\\/]/i);

  const response = await request(result.path);
  assert.equal(response.status, 200);
  assert.equal(headerName(response), result.fields.Filename);
  const [entry, ...others] = readZip(response.body);
  assert.equal(others.length, 0);
  assert.equal(entry.name, 'INNA - Heaven.mp3');
  assert.deepEqual(entry.data, harness.audioOf('heavenheave', 300_000), 'all of the audio');
  assert.equal(entry.method, 8, 'DEFLATE');
  assert.equal(entry.mode, 0o100644, 'readable after unzip on Linux and macOS');
  assert.equal(runs.length, 0, 'nothing was requested from the provider');
  const token = result.path.split('/').pop();
  assert.ok(!logs.join('\n').includes(token), 'the token is not logged');
  assert.ok(!JSON.stringify(getAnalyticsSnapshot()).includes(token));
});

test('performance logging changes nothing but the logs', async () => {
  process.env.PERF_LOGGING = 'true';
  try {
    const user = createUser();
    await user.say('download heaven');
    assert.equal((await user.result()).title, 'Download ready');
    assert.match(logs.join('\n'), /\[PERF\]\[dl-[0-9a-f]+\] SUMMARY .*outcome=success/);
  } finally {
    delete process.env.PERF_LOGGING;
  }
});

test('a song name found on YouTube Music is acquired, stored once and then reused', async () => {
  songs.set('some new song', song('newsongnew1', 'New Song', 'Artist'));
  videos.set('newsongnew1', { title: 'Artist - New Song (Official Audio)' });
  const user = createUser();
  await user.say('download some new song');
  const first = await user.result();
  assert.equal(first.title, 'Download ready');
  assert.equal(first.fields.Source, 'Newly Acquired');
  assert.equal(first.fields.Filename, 'Artist - New Song.zip');
  const [entry] = readZip((await request(first.path)).body);
  assert.equal(entry.name, 'Artist - New Song.mp3');
  assert.deepEqual(entry.data, harness.audioOf('newsongnew1'));
  assert.equal(downloads().length, 1);

  await user.say('download https://youtu.be/newsongnew1');
  const second = await user.result();
  assert.equal(second.fields.Source, 'Local Library');
  assert.equal(second.fields.Filename, first.fields.Filename, 'by name and by link alike');
  assert.equal(downloads().length, 1);
  assert.equal(recordsOf('newsongnew1').length, 1);
});

test('the library is checked again once a name is resolved to a video', async () => {
  await harness.addLibraryTrack({ id: 'knownknown1', title: 'Zzyzx', artist: 'Someone' });
  songs.set('words that match nothing stored', song('knownknown1', 'Other Title', 'Someone'));
  const user = createUser();
  await user.say('download words that match nothing stored');
  const result = await user.result();
  assert.equal(result.fields.Source, 'Local Library');
  assert.equal(result.fields.Filename, 'Someone - Zzyzx.zip');
  assert.equal(runs.length, 0);
});

test('without a YouTube Music match, or without its audio, the regular upload is used', async () => {
  searches.set('obscure upload', 'obscureuplo');
  videos.set('obscureuplo', { title: 'Obscure Upload' });
  const user = createUser();
  await user.say('download obscure upload');
  const result = await user.result();
  assert.equal(result.description, '**Obscure Upload**', 'no invented artist');
  assert.equal(result.fields.Filename, 'Obscure Upload.zip');
  assert.equal(readZip((await request(result.path)).body)[0].name, 'Obscure Upload.mp3');

  songs.set('blocked song', song('blockedsong', 'Blocked', 'Band'));
  searches.set('blocked song', 'openupload1');
  videos.set('openupload1', { title: 'Band - Blocked (Live)' });
  await user.say('download blocked song');
  assert.equal((await user.result()).fields.Filename, 'Band - Blocked (Live).zip');
});

test('an unknown name fails with a clear message and leaves nothing behind', async () => {
  const user = createUser();
  await user.say('download no such song anywhere');
  const result = await user.result();
  assert.equal(result.title, 'Download failed');
  assert.match(result.description, /find that track/);
  assert.equal(result.path, null);
  assert.equal(downloads().length, 0);
});

test('a link is acquired in one yt-dlp run with canonical metadata when there is some', async () => {
  videos.set('linkedvide1', { title: 'INNA - Up (Official Video)', ext: 'm4a' });
  songDetails.set('linkedvide1', song('linkedvide1', 'Up', 'INNA'));
  const user = createUser();
  await user.say('!download https://www.youtube.com/watch?v=linkedvide1');
  const result = await user.result();
  assert.equal(result.fields.Filename, 'INNA - Up.zip');
  assert.equal(readZip((await request(result.path)).body)[0].name, 'INNA - Up.mp3');
  assert.deepEqual(runs.map(({ kind }) => kind), ['download']);
});

test('a record whose file is gone is acquired again and keeps its metadata', async () => {
  const track = await harness.addLibraryTrack({ id: 'lostfilelos', title: 'Lost', artist: 'Band' });
  fs.rmSync(track.filePath);
  videos.set('lostfilelos', { title: 'some upload title' });
  const user = createUser();
  await user.say('download https://youtu.be/lostfilelos');
  const result = await user.result();
  assert.equal(result.fields.Source, 'Newly Acquired');
  assert.equal(result.fields.Filename, 'Band - Lost.zip');
  assert.equal(recordsOf('lostfilelos').length, 1);
});

test('simultaneous requests for one video share its acquisition', async () => {
  videos.set('sharedvide1', { title: 'Shared', durationMs: 50 });
  const users = ['one', 'two', 'three'].map((name) => createUser(name));
  await Promise.all(users.map((user) => user.say('download https://youtu.be/sharedvide1')));
  for (const user of users) assert.equal((await user.result()).title, 'Download ready');
  assert.equal(downloads().length, 1);
  assert.equal(recordsOf('sharedvide1').length, 1);
});

test('refusals are not retried, a short network problem is', async () => {
  videos.set('privatevid1', { title: 'x', failures: Array(20).fill('Private video. Sign in') });
  const user = createUser();
  await user.say('download https://youtu.be/privatevid1');
  assert.match((await user.result()).description, /not available for downloads/);
  assert.ok(runs.length <= 2, `${runs.length} runs`);

  runs.length = 0;
  // Fails the first run and its metadata lookup, then works.
  videos.set('flakyvideo1', { title: 'Flaky', failures: Array(2).fill('Connection reset by peer') });
  await user.say('download https://youtu.be/flakyvideo1');
  assert.equal((await user.result()).title, 'Download ready');
  assert.match(logs.join('\n'), /ready source=acquired .*retries=1/);
});

test('foreign addresses are refused without any request', async () => {
  const user = createUser();
  for (const url of [
    'http://169.254.169.254/latest',
    'https://evil.example/watch?v=heavenheave',
    'https://youtube.com.evil.example/playlist?list=PL0123456789'
  ]) {
    await user.say(`download ${url}`);
    assert.match((await user.result()).description, /not supported/);
  }
  assert.equal(runs.length, 0);
});

test('the prompt accepts a name, repeats itself, survives an attachment and can be cancelled', async () => {
  const user = createUser('prompted');
  const prompt = await user.say('download');
  assert.equal(prompt.payload.embeds[0].title, 'Music Download');
  await user.say('');
  const again = await user.say('download');
  assert.equal(again.payload.embeds[0].title, 'Music Download', 'not a search for "download"');
  assert.match(prompt.edits.at(-1).embeds[0].description, /Replaced/);
  await createUser('bystander').say('heaven');
  await user.say('heaven');
  assert.equal((await user.result()).fields.Filename, 'INNA - Heaven.zip');

  const last = await user.say('download');
  await user.say('cancel');
  assert.match(last.edits.at(-1).embeds[0].description, /cancelled/);
});

test('nothing is prepared when no link could be given out', async () => {
  const user = createUser();
  const { publicBaseUrl } = harness.config;
  harness.config.publicBaseUrl = null;
  try {
    await user.say('download https://youtu.be/neverloaded');
  } finally {
    harness.config.publicBaseUrl = publicBaseUrl;
  }
  assert.match((await user.result()).description, /not configured/);
  assert.equal(runs.length, 0);
  const { n } = harness
    .getDatabase()
    .prepare('SELECT count(*) AS n FROM download_requests WHERE status = ?')
    .get('preparing');
  assert.equal(n, 0);
});

test('a user can only prepare so many downloads at once', async () => {
  for (const id of ['slowvideo01', 'slowvideo02', 'slowvideo03'])
    videos.set(id, { title: id, durationMs: 60 });
  const user = createUser('busy');
  const sent = await Promise.all(
    [1, 2, 3].map((n) => user.say(`download https://youtu.be/slowvideo0${n}`))
  );
  assert.equal(sent.length, 3);
  const results = await Promise.all(user.replies.map((reply) => user.result(reply)));
  const refused = results.filter(({ description }) => /already have a download/.test(description));
  assert.equal(refused.length, 1);
  assert.equal(results.filter(({ title }) => title === 'Download ready').length, 2);
});
