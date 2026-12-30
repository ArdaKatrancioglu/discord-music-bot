// Playlist downloads from the Discord message to the bytes of the ZIP. Only Discord, the yt-dlp
// process and YouTube Music are replaced (see scripts/download-harness.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

delete process.env.PERF_LOGGING;
const harness = require('../scripts/download-harness');
const { scheduler } = require('../src/services/trackAcquisitionService');
const { downloadTrack } = require('../src/services/downloadService');
const { handleDownloadInteraction } = require('../src/services/musicDownloadService');
const { getAnalyticsSnapshot } = require('../src/services/analyticsService');
const { extractYouTubePlaylistUrl } = require('../src/core/youtubeMetadata');
const { config, createUser, playlists, videos, runs, request, readZip, sleep } = harness;

const defaults = { ...config };
let logs = [];
test.before(() => harness.start());
test.after(() => harness.stop());
test.beforeEach((t) => {
  logs = [];
  runs.length = 0;
  Object.assign(config, defaults, { progressIntervalMs: 20 });
  Object.assign(scheduler, {
    concurrency: 2,
    minIntervalMs: 1,
    retryBaseMs: 5,
    rateLimitBaseMs: 5,
    pausedUntil: -Infinity,
    limitStreak: 0
  });
  for (const method of ['log', 'warn', 'error'])
    t.mock.method(console, method, (...args) => logs.push(args.join(' ')));
});

const downloads = () => runs.filter(({ kind }) => kind === 'download');
const lastBatch = () =>
  getAnalyticsSnapshot().recentEvents.findLast(({ type }) => type === 'download-batch');
let lists = 0;
// A new playlist of `count` tracks; the first `local` of them are in the library.
async function createPlaylist(count, { local = 0, title = 'My Playlist', video = {} } = {}) {
  const prefix = `p${String(++lists).padStart(3, '0')}`;
  const ids = Array.from({ length: count }, (_, i) => `${prefix}t${String(i).padStart(6, '0')}`);
  for (const [index, id] of ids.entries()) {
    const name = `${prefix} Track ${index}`;
    if (index < local) await harness.addLibraryTrack({ id, title: name, artist: 'Library Artist' });
    else {
      videos.set(id, { title: name, ...video });
      harness.songDetails.set(id, {
        musicId: id,
        title: name,
        artist: 'New Artist',
        artists: [{ id: null, name: 'New Artist' }]
      });
    }
  }
  const list = `PL${prefix}0123456789`;
  playlists.set(list, { title, ids });
  return { ids, list, url: `https://www.youtube.com/playlist?list=${list}` };
}
async function download(url, user = createUser()) {
  const sent = await user.say(`download ${url}`);
  return { ...(await user.result(sent)), sent };
}
const entriesOf = async ({ path }) => readZip((await request(path)).body);

test('playlist links are told apart from single videos and mixes', () => {
  const url = 'https://www.youtube.com/playlist?list=PL0123456789';
  for (const link of [
    url,
    'youtube.com/playlist?list=PL0123456789',
    'https://music.youtube.com/playlist?list=PL0123456789&si=x',
    'https://www.youtube.com/watch?v=abcdefghijk&list=PL0123456789&index=2'
  ])
    assert.equal(extractYouTubePlaylistUrl(link), url, link);
  for (const link of [
    'https://youtu.be/abcdefghijk',
    'https://www.youtube.com/watch?v=abcdefghijk&list=RDabcdefghijk',
    'https://evil.example/playlist?list=PL0123456789',
    'some song'
  ])
    assert.equal(extractYouTubePlaylistUrl(link), null, link);
});

for (const count of [10, 30, 100]) {
  test(`${count} tracks, partly from the library, become one ordered archive`, async () => {
    const local = Math.floor(count * 0.4);
    const { ids, url } = await createPlaylist(count, { local });
    const result = await download(url);
    assert.equal(result.title, 'Download ready');
    assert.equal(result.description, 'Playlist: My Playlist');
    assert.equal(result.fields.Source, 'Mixed');
    assert.equal(result.fields.Tracks, String(count));
    assert.equal(result.fields.Filename, `ZeWhiteRabbit icin ${count} muzik.zip`);
    assert.equal(result.fields['Link expires'], '10 minutes');
    assert.equal(result.sent.edits.filter(({ embeds }) => embeds[0].title === 'Download ready').length, 1);

    const response = await request(result.path);
    assert.match(
      response.headers['content-disposition'],
      new RegExp(`filename="ZeWhiteRabbit icin ${count} muzik\\.zip"`)
    );
    const entries = readZip(response.body);
    assert.equal(entries.length, count);
    for (const [index, id] of ids.entries()) {
      const artist = index < local ? 'Library Artist' : 'New Artist';
      assert.match(entries[index].name, new RegExp(`^${artist} - .* Track ${index}\\.mp3$`));
      assert.deepEqual(entries[index].data, harness.audioOf(id));
    }
    assert.equal(downloads().length, count - local, 'library tracks are not requested');
    const metrics = lastBatch();
    assert.equal(metrics.requested, count);
    assert.equal(metrics.local, local);
    assert.equal(metrics.acquired, count - local);
    assert.equal(metrics.archiveBytes, response.body.length);
  });
}

test('a library playlist needs only the listing; one track is named like a single', async () => {
  const all = await createPlaylist(10, { local: 10 });
  const result = await download(all.url);
  assert.equal(result.fields.Source, 'Local Library');
  assert.deepEqual(runs.map(({ kind }) => kind), ['playlist']);

  const one = await createPlaylist(1, { local: 1 });
  const single = await download(one.url);
  assert.match(single.fields.Filename, /^Library Artist - p\d+ Track 0\.zip$/);
  assert.equal(single.fields.Tracks, '1');
  assert.equal((await entriesOf(single)).length, 1);
});

test('the interactive prompt accepts a playlist, and a missing title is not invented', async () => {
  const { url } = await createPlaylist(3, { title: '' });
  const user = createUser('prompted');
  await user.say('download');
  await user.say(url);
  const result = await user.result();
  assert.equal(result.description, '');
  assert.equal(result.fields.Filename, 'prompted icin 3 muzik.zip');
});

test('duplicates are packed once, and equal names do not overwrite each other', async () => {
  const { ids, list, url } = await createPlaylist(3);
  playlists.get(list).ids = [ids[0], ids[1], ids[0], ids[2], ids[1]];
  // Two different recordings with the same credits.
  harness.songDetails.set(ids[2], harness.songDetails.get(ids[1]));
  const result = await download(url);
  assert.equal(result.fields.Tracks, '3');
  assert.equal(downloads().length, 3);
  const names = (await entriesOf(result)).map(({ name }) => name);
  assert.equal(names[2], names[1].replace('.mp3', ' (2).mp3'));
  assert.equal(lastBatch().duplicates, 2);
  assert.equal(lastBatch().requested, 5);
});

test('failed tracks make a partial result that says so', async () => {
  const { ids, list, url } = await createPlaylist(6);
  videos.get(ids[1]).failures = Array(20).fill('Private video. Sign in');
  videos.delete(ids[4]);
  playlists.get(list).ids.push('deletedvid1');
  videos.set('deletedvid1', { title: '[Deleted video]' });
  const result = await download(url);
  assert.equal(result.title, 'Download ready');
  assert.match(result.description, /Partial result: 3 of 7 tracks could not be included/);
  assert.equal(result.fields.Tracks, '4');
  assert.equal(result.fields.Failed, '3');
  assert.equal(result.fields.Filename, 'ZeWhiteRabbit icin 4 muzik.zip');
  assert.equal((await entriesOf(result)).length, 4);
  assert.ok(!runs.some(({ id }) => id === 'deletedvid1'), 'known to be gone');
  assert.equal(getAnalyticsSnapshot().downloadFeature.batchPartials, 1);
});

test('without any usable track there is neither an archive nor a link', async () => {
  const { ids, url } = await createPlaylist(3);
  for (const id of ids) videos.delete(id);
  const files = fs.readdirSync(config.downloadDirectory()).length;
  const result = await download(url);
  assert.equal(result.title, 'Download failed');
  assert.equal(result.path, null);
  assert.equal(fs.readdirSync(config.downloadDirectory()).length, files);
  assert.equal((await download('https://www.youtube.com/playlist?list=PLmissing000')).title, 'Download failed');
});

test('limits on tracks and archive size are enforced before the work is done', async () => {
  config.maxPlaylistTracks = 5;
  const long = await createPlaylist(6);
  assert.match((await download(long.url)).description, /Up to 5 tracks/);
  assert.equal(downloads().length, 0);
  const fitting = await createPlaylist(5, { local: 5 });
  assert.equal((await download(fitting.url)).fields.Tracks, '5');

  config.maxPlaylistTracks = 100;
  config.maxArchiveBytes = 100_000;
  const { url } = await createPlaylist(30, { video: { size: 30_000, durationMs: 40 } });
  const result = await download(url);
  assert.match(result.description, /too large/);
  assert.ok(downloads().length <= 6, `stopped after ${downloads().length} of 30`);
});

test('two playlists share one queue, one acquisition per track and the default 500 ms spacing', async () => {
  assert.equal(defaults.acquisitionConcurrency, 2);
  assert.equal(defaults.acquisitionIntervalMs, 500);
  scheduler.minIntervalMs = defaults.acquisitionIntervalMs;
  const a = await createPlaylist(4, { video: { durationMs: 1300 } });
  const b = await createPlaylist(3, { video: { durationMs: 1300 } });
  playlists.get(b.list).ids.push(a.ids[3]);
  const results = await Promise.all([
    download(a.url, createUser('first')),
    download(b.url, createUser('second'))
  ]);
  assert.deepEqual(results.map(({ fields }) => fields.Tracks), ['4', '4']);

  assert.equal(downloads().length, 7, 'the common track was acquired once');
  const starts = runs.map(({ startedAt }) => startedAt).sort((x, y) => x - y);
  const gaps = starts.slice(1).map((at, index) => at - starts[index]);
  // The process starts a moment after the scheduler decided; that moment varies slightly.
  assert.ok(gaps.every((gap) => gap >= 490), `gaps ${gaps.map(Math.round)}`);
  const overlap = (at) => runs.filter((run) => run.startedAt <= at && run.endedAt > at).length;
  assert.equal(Math.max(...starts.map(overlap)), 2, 'both places are used, never more');
});

test('a rate limit pauses all work, then the playlist completes', async () => {
  const { ids, url } = await createPlaylist(5);
  const limit = 'HTTP Error 429: Too Many Requests (Retry-After: 1)';
  videos.get(ids[0]).failures = [limit];
  scheduler.concurrency = 1;
  const result = await download(url);
  assert.equal(result.fields.Tracks, '5');
  const [refused, next] = downloads();
  assert.ok(next.startedAt - refused.endedAt >= 1000, 'Retry-After is honoured');
  assert.equal(downloads().length, 6, 'no other strategy or account was tried in between');
  assert.equal(lastBatch().rateLimits, 1);
  assert.equal(lastBatch().retries, 1);
});

test('when the provider keeps refusing, finished tracks are delivered and requests stop', async () => {
  const { ids, url } = await createPlaylist(40, { local: 2 });
  for (const id of ids.slice(3)) videos.get(id).failures = Array(20).fill('HTTP Error 429');
  scheduler.concurrency = 1;
  const result = await download(url);
  assert.equal(result.fields.Tracks, '3');
  assert.equal(result.fields.Failed, '37');
  assert.ok(downloads().length <= 6, `${downloads().length} requests`);
  assert.doesNotMatch(result.text, /rate.?limit|429/i);
});

test('playback does not wait for a playlist, and the playlist gives way to it', async () => {
  const { url } = await createPlaylist(8, { video: { durationMs: 60 } });
  const pending = download(url);
  await sleep(80);
  const songs = ['playback001', 'playback002'];
  const requestedAt = performance.now();
  const played = songs.map((id) => {
    videos.set(id, { title: id, durationMs: 200 });
    return downloadTrack({
      id,
      url: `https://www.youtube.com/watch?v=${id}`,
      titleSan: 'x',
      filenameTemplate: `${id}_x.%(ext)s`
    });
  });
  await Promise.all(played);
  const playback = downloads().filter(({ id }) => songs.includes(id));
  for (const run of playback) assert.ok(run.startedAt - requestedAt < 50, 'started at once');
  const until = Math.min(...playback.map(({ endedAt }) => endedAt));
  const background = downloads().filter(
    ({ id, startedAt }) => !songs.includes(id) && startedAt > requestedAt && startedAt < until
  );
  assert.equal(background.length, 0, 'nothing new was started meanwhile');
  assert.equal((await pending).fields.Tracks, '8');
});

test('playback goes on with its own strategies when a shared background run gives up', async () => {
  const id = 'sharedlimit';
  videos.set(id, { title: 'x', durationMs: 20, failures: ['HTTP Error 429'] });
  const options = {
    id,
    url: `https://www.youtube.com/watch?v=${id}`,
    titleSan: 'x',
    filenameTemplate: `${id}_x.%(ext)s`
  };
  const background = downloadTrack({ ...options, background: true });
  const playback = downloadTrack(options);
  await assert.rejects(background, { providerLimit: true });
  assert.ok((await playback).filePath);
});

test('cancelling stops the queue, by command or by the button of the owner', async () => {
  for (const how of ['command', 'button']) {
    runs.length = 0;
    const { url } = await createPlaylist(20, { video: { durationMs: 40 } });
    const user = createUser(`cancels-${how}`);
    const sent = await user.say(`download ${url}`);
    await sleep(150);
    if (how === 'command') {
      const reply = await user.say('download cancel');
      assert.match(reply.payload, /Cancelling/);
    } else {
      const [button] = sent.edits.at(-1).components[0].components;
      const press = (userId) => {
        const answers = [];
        const interaction = {
          isButton: () => true,
          customId: button.custom_id,
          user: { id: userId },
          reply: async ({ content }) => answers.push(content),
          deferUpdate: async () => answers.push('cancelled')
        };
        return handleDownloadInteraction(interaction).then(() => answers);
      };
      assert.match((await press('id-somebody'))[0], /Only the person/);
      assert.deepEqual(await press(user.id), ['cancelled']);
      assert.match((await press(user.id), await user.result(sent), await press(user.id))[0], /ended/);
    }
    const result = await user.result(sent);
    assert.equal(result.description, 'Download cancelled.');
    assert.equal(sent.edits.at(-1).components.length, 0);
    const started = downloads().length;
    assert.ok(started < 12, `${started} of 20 started`);
    await sleep(100);
    assert.equal(downloads().length, started, 'nothing starts afterwards');
    assert.equal(lastBatch().reason, 'cancelled');
  }
});

test('progress is one message, edited at intervals, with counts that add up', async () => {
  config.progressIntervalMs = 100;
  const { url } = await createPlaylist(30, { local: 10, video: { durationMs: 40 } });
  const user = createUser('watching');
  const result = await download(url, user);
  assert.equal(user.replies.length, 1);
  const { edits } = result.sent;
  const progress = edits.map(({ embeds }) => embeds[0].description).filter((x) => /Progress/.test(x));
  assert.ok(progress.length >= 2 && progress.length <= 10, `${progress.length} edits for 20 tracks`);
  const times = edits.slice(0, -1).map(({ at }) => at);
  assert.ok(times.slice(1).every((at, i) => at - times[i] >= 95), 'throttled');
  const number = (text, label) => Number(new RegExp(`${label}: (\\d+)`).exec(text)?.[1] || 0);
  for (const text of progress) {
    assert.match(text, /^Playlist: My Playlist\n\nProgress: \d+ \/ 30 tracks\n[█░]{16}\n/);
    const done = number(text, 'Progress');
    assert.equal(number(text, 'Local library') + number(text, 'Newly acquired'), done);
    if (/Remaining/.test(text)) assert.equal(number(text, 'Remaining'), 30 - done);
  }
});

test('tracks are converted side by side and count as done only when they are MP3', async () => {
  const { conversions } = harness;
  const limit = config.conversionConcurrency;
  const count = 2 * limit + 1;
  const { url } = await createPlaylist(count, { local: count });
  Object.assign(conversions, { peak: 0, durationMs: 150 });
  try {
    const { sent } = await download(url);
    assert.equal(conversions.peak, limit, 'every place is used, never more');
    const texts = sent.edits.map(({ embeds }) => embeds[0].description);
    const done = texts.flatMap((text) => /Progress: (\d+)/.exec(text)?.[1] ?? []).map(Number);
    assert.equal(done[0], 0, 'found is not done');
    assert.ok(done.some((n) => n > 0 && n < count), `progress ${done}`);
    for (const text of texts)
      if (/Creating the ZIP/.test(text)) assert.match(text, new RegExp(`${count} / ${count} `));
  } finally {
    conversions.durationMs = 0;
  }
});

test('the metrics of a playlist reach the log and the statistics', async () => {
  const { url } = await createPlaylist(6, { local: 2, video: { durationMs: 60 } });
  await download(url);
  const batch = lastBatch();
  for (const name of ['playlistMs', 'queueWaitMs', 'archiveMs', 'totalMs', 'tracksPerMinute'])
    assert.ok(batch[name] > 0, name);
  assert.ok(batch.acquisitionMs >= 4 * 60);
  assert.ok(batch.effectiveConcurrency > 1 && batch.effectiveConcurrency <= 2, batch.effectiveConcurrency);
  assert.match(logs.join('\n'), /\[Download\] dl-\w+ ready source=mixed requested=6 .*tracksPerMinute=/);
  const user = createUser('admin');
  const stats = await user.say('!stats');
  assert.match(stats.payload.embeds[1].description, /Playlists: \d+\/\d+ prepared/);
});
