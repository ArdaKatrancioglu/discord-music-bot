const test = require('node:test');
const assert = require('node:assert/strict');
const {
  capture,
  catalogSong,
  client,
  control,
  createMessage,
  find,
  handlePlayRequest,
  sessions,
  shutDown,
  sleep,
  stopSession,
  until,
  videos
} = require('./support/playHarness');
const { getTrackFromCache, addTrackToCache } = require('../src/core/musicIndex');

const playing = (guild) => sessions.get(guild)?.player.state.status === 'playing';
const play = (guild, query, message = createMessage(guild)) =>
  handlePlayRequest(client, message, query);

test.beforeEach(() => {
  process.env.PERF_LOGGING = 'true';
  Object.assign(control, {
    catalogDelayMs: 0,
    albumDelayMs: 0,
    discordDelayMs: 0,
    failingClients: 0,
    metadataCalls: [],
    downloadCalls: [],
    catalogCalls: [],
    unavailable: new Set(),
    upNext: async () => ({ contents: [] })
  });
});
test.after(async () => {
  delete process.env.PERF_LOGGING;
  await shutDown();
});

test('a catalog song plays without yt-dlp metadata and gains optional details afterwards', async () => {
  control.catalog['midnight glass nova'] = [
    catalogSong('live0000001', 'Midnight Glass (Live)', 'Nova'),
    catalogSong('glass000001', 'Midnight Glass', 'Nova')
  ];
  control.albumDelayMs = 80;
  const run = await capture(async (all) => {
    await play('g1', 'midnight glass nova');
    await until(() => playing('g1'));
    const track = sessions.get('g1').currentTrack;
    assert.equal(track.id, 'glass000001', 'an unrequested live version is not chosen');
    assert.deepEqual([track.title, track.artist, track.album], ['Midnight Glass', 'Nova', 'Album']);
    assert.equal(track.duration, 200);
    assert.equal(track.year, null, 'playback did not wait for the album');
    await until(() => find(all, 'music_enrichment').length && track.year);
    assert.equal(track.year, 2013);
    assert.equal(track.artworkUrl, 'https://img.example/large');
  });
  assert.deepEqual(control.metadataCalls, []);
  assert.ok(!control.catalogCalls.some((call) => call.startsWith('info:')));
  assert.match(find(run.lines, 'external_search')[0], /provider=youtube-music matched=true/);
  assert.match(find(run.lines, 'metadata')[0], /status=skipped reason=catalog-match/);
  assert.match(find(run.lines, 'music_enrichment')[0], /background=true/);
  const order = run.lines.map((line) => line.split(/\s+/)[1]);
  assert.ok(order.indexOf('first_audio') < order.indexOf('music_enrichment'));
  const stored = getTrackFromCache({ id: 'glass000001' });
  assert.deepEqual([stored.year, stored.metadataSource], [2013, 'youtube-music']);
});

test('the library is matched by music ID as well as video ID', async () => {
  addTrackToCache({
    id: 'videovideo1',
    title: 'Completely Renamed',
    artist: 'Someone',
    videoTitle: 'x',
    titleSan: 'x',
    filePath: '/library/a.webm',
    duration: 100,
    musicId: 'musicmusic1'
  });
  control.catalog['paper moons'] = [catalogSong('musicmusic1', 'Paper Moons', 'Ada')];
  await capture(() => play('g2', 'paper moons'));
  assert.equal(sessions.get('g2').currentTrack.id, 'videovideo1');
  await capture(() => play('g3', 'https://music.youtube.com/watch?v=musicmusic1'));
  assert.equal(sessions.get('g3').currentTrack.id, 'videovideo1');
  assert.deepEqual([control.downloadCalls, control.metadataCalls], [[], []]);
});

test('repeating a query picks another catalog result, excluding both IDs of the served track', async () => {
  control.catalog['paper moons'] = [
    catalogSong('musicmusic1', 'Paper Moons', 'Ada'),
    catalogSong('musicmusic2', 'Paper Moons', 'Bea')
  ];
  await capture(() => play('g2', 'paper moons'));
  assert.deepEqual(control.downloadCalls, ['musicmusic2']);
  assert.equal(sessions.get('g2').queue.at(-1).artist, 'Bea');
});

test('unmatched queries and undownloadable catalog songs fall back to YouTube', async () => {
  control.catalog['second song'] = [catalogSong('unrelated01', 'Something Else', 'Nobody')];
  await capture(() => play('g4', 'second song'));
  assert.equal(sessions.get('g4').currentTrack.id, videos['second song']);

  control.catalog['third song'] = [catalogSong('blocked0001', 'Third Song', 'Nobody')];
  control.unavailable.add('blocked0001');
  control.metadataCalls = [];
  await capture(() => play('g5', 'third song'));
  assert.match(control.metadataCalls[0], /^ytsearch10:third song$/);
  assert.deepEqual(control.downloadCalls.slice(-2), ['blocked0001', videos['third song']]);
  assert.equal(sessions.get('g5').currentTrack.id, videos['third song']);
});

test('slow Discord messages do not delay playback and never outlive it', async () => {
  control.discordDelayMs = 250;
  control.catalog['slow chat'] = [catalogSong('slowchat001', 'Slow Chat', 'Ada')];
  const message = createMessage('g6');
  await capture(async () => {
    const started = performance.now();
    const request = play('g6', 'slow chat', message);
    await until(() => playing('g6'));
    assert.ok(performance.now() - started < 200, 'playback waited for Discord');
    await request;
  });
  // The first message was still being sent; everything newer was replaced by its removal.
  assert.deepEqual(message.replies, ['Finding the track…', '(deleted)']);
});

test('rejected status messages do not affect playback', async () => {
  control.catalog['no permissions'] = [catalogSong('noperms0001', 'No Permissions', 'Ada')];
  const message = createMessage('g7');
  message.reply = async () => {
    throw new Error('Missing Permissions');
  };
  await capture(async () => {
    await play('g7', 'no permissions', message);
    await until(() => playing('g7'));
  });
});

test('stopping during the search cancels the request and removes its status', async () => {
  control.catalogDelayMs = 60;
  control.catalog['too late'] = [catalogSong('toolate0001', 'Too Late', 'Ada')];
  const message = createMessage('g8');
  const { lines } = await capture(async () => {
    const request = play('g8', 'too late', message);
    await sleep(30);
    stopSession(sessions.get('g8'));
    await request;
  });
  assert.deepEqual(control.downloadCalls, []);
  assert.equal(message.replies.at(-1), '(deleted)');
  assert.match(
    find(lines, 'SUMMARY')[0],
    /outcome=cancelled .*reason=session-stopped-during-search/
  );
});

test('concurrent requests for one new video enrich once and both tracks are updated', async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  control.upNext = async (id) => {
    await gate;
    return { contents: [catalogSong(id, 'Verified Title', 'Verified Artist')] };
  };
  const requests = [];
  global.fetch = async (url) => {
    // Tracks of earlier tests may still be loading their lyrics.
    if (/silent|Verified/.test(url)) requests.push(String(url));
    return { ok: true, status: 200, json: async () => [] };
  };
  await capture(async () => {
    await Promise.all([play('g9', 'silent song'), play('g10', 'silent song')]);
    const tracks = [sessions.get('g9').currentTrack, sessions.get('g10').currentTrack];
    assert.deepEqual(
      tracks.map((track) => track.title),
      ['silent song', 'silent song']
    );
    await sleep(40);
    assert.equal(requests.length, 0, 'lyrics must wait for the verified title');
    release();
    await until(() => tracks.every((track) => track.artist === 'Verified Artist'));
    await until(() => requests.length);
  });
  const lookups = control.catalogCalls.filter((call) => call === `info:${videos['silent song']}`);
  assert.equal(lookups.length, 1);
  assert.match(requests[0], /track_name=Verified\+Title/);
  assert.equal(getTrackFromCache({ id: videos['silent song'] }).artist, 'Verified Artist');
});

test('queued tracks keep request order and are enriched while waiting', async () => {
  control.catalog['queue one'] = [catalogSong('queueone001', 'Queue One', 'Ada')];
  control.catalog['queue two'] = [catalogSong('queuetwo001', 'Queue Two', 'Ada')];
  control.catalog['queue three'] = [catalogSong('queuetri001', 'Queue Three', 'Ada')];
  const last = createMessage('g11');
  await capture(async () => {
    await play('g11', 'queue one');
    await play('g11', 'queue two');
    await play('g11', 'queue three', last);
    const session = sessions.get('g11');
    assert.deepEqual(
      [session.currentTrack, ...session.queue].map((track) => track.id),
      ['queueone001', 'queuetwo001', 'queuetri001']
    );
    await until(() => session.queue.every((track) => track.year === 2013));
  });
  assert.equal(last.replies.at(-1), 'Added to queue · Ada – Queue Three');
});
