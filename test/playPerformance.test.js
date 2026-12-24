const test = require('node:test');
const assert = require('node:assert/strict');
const {
  capture,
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
} = require('./support/playHarness');

test.beforeEach(() => {
  process.env.PERF_LOGGING = 'true';
});
test.after(async () => {
  delete process.env.PERF_LOGGING;
  await shutDown();
});

test('cache miss: every stage, retry and fallback is attributed to the request', async () => {
  // The catalog search and the first enrichment attempt both fail to connect.
  control.failingClients = 2;
  const message = createMessage('g1', 'p first song');
  const { lines } = await capture(async (all) => {
    await handleMessage(client, message);
    await until(() => find(all, 'SUMMARY').length && find(all, 'lyrics').length);
    await until(() => find(all, 'music_enrichment').length);
  });
  assert.equal(Object.keys(byRequest(lines)).length, 1);
  assert.match(lines[0], /request_received .*origin=command/);
  for (const stage of [
    'request_validation',
    'voice_connect',
    'session_init',
    'voice_ready',
    'lexical_search',
    'discord_status',
    'external_search',
    'metadata',
    'cache_lookup',
    'audio_ready',
    'music_enrichment',
    'music_client_init',
    'music_queue_wait',
    'music_api',
    'music_cache_write',
    'library_persist',
    'index_sync',
    'queue_insert',
    'queue_wait',
    'ffmpeg_init',
    'audio_resource_create',
    'player_playing',
    'first_audio',
    'lyrics_cache_lookup',
    'lyrics_queue_wait',
    'lyrics_api',
    'lyrics'
  ]) {
    assert.ok(find(lines, stage).length, `${stage} is missing`);
  }

  const metadata = find(lines, 'metadata_attempt');
  assert.match(metadata[0], /status=failed attempt=1 with_cookies=false error=access-denied/);
  assert.match(metadata[1], /status=ok attempt=2 with_cookies=true/);
  assert.match(find(lines, 'external_search')[0], /status=failed provider=youtube-music/);
  assert.match(find(lines, 'metadata')[0], /includes_search=true attempts=2/);
  assert.match(find(lines, 'download_attempt')[0], /status=failed .*error=access-denied/);
  assert.match(find(lines, 'download_attempt')[1], /status=ok .*strategy=anyAudio/);
  assert.match(find(lines, 'music_attempt')[0], /status=failed attempt=1/);
  assert.match(find(lines, 'music_attempt')[1], /status=ok attempt=2/);
  assert.match(
    find(lines, 'cache_lookup')[0],
    /cache=miss lookup=after-metadata|lookup=after-metadata cache=miss/
  );

  assert.ok(number(find(lines, 'metadata')[0], /([\d.]+) ms/) >= 38);
  const elapsed = lines
    .filter((l) => stageOf(l) !== 'SUMMARY')
    .map((l) => number(l, /elapsed=([\d.]+)ms/));
  assert.deepEqual(
    elapsed,
    [...elapsed].sort((a, b) => a - b)
  );
  const summary = find(lines, 'SUMMARY')[0];
  assert.match(summary, /outcome=playing cache_hit=false playback=immediate .*track=aaaaaaaaaaa/);
  assert.equal(
    number(summary, /total=([\d.]+)ms/) >=
      number(find(lines, 'player_playing')[0], /elapsed=([\d.]+)ms/),
    true
  );
  assert.doesNotMatch(lines.join('\n'), /https?:|signature|private/);
});

test('cache hits skip the network stages for both URL and text requests', async () => {
  for (const query of [`https://youtu.be/${videos['first song']}`, 'first song']) {
    const session = sessions.get('g2');
    if (session) stopSession(session);
    const { lines } = await capture(async (all) => {
      await handlePlayRequest(client, createMessage('g2'), query);
      await until(() => find(all, 'SUMMARY').length);
    });
    assert.match(lines[0], /origin=autoplay/);
    for (const stage of ['metadata', 'audio_ready', 'music_enrichment', 'library_persist']) {
      assert.match(find(lines, stage)[0], /status=skipped reason=cache-hit/);
    }
    const lookup = query.startsWith('http') ? 'cache_lookup' : 'lexical_search';
    assert.match(find(lines, lookup)[0], /status=ok .*cache=hit/);
    assert.match(find(lines, 'SUMMARY')[0], /cache_hit=true playback=immediate/);
  }
});

test('concurrent requests keep their own timeline, including one that waits in the queue', async () => {
  const { lines } = await capture(async (all) => {
    await Promise.all([
      handlePlayRequest(client, createMessage('g3'), 'second song'),
      handlePlayRequest(client, createMessage('g4'), 'third song'),
      handlePlayRequest(client, createMessage('g3'), `https://youtu.be/${videos['first song']}`)
    ]);
    await until(() => find(all, 'SUMMARY').length === 2);
    await sleep(60);
    sessions.get('g3').player.stop();
    await until(() => find(all, 'SUMMARY').length === 3);
  });
  const requests = Object.values(byRequest(lines));
  assert.equal(requests.length, 3);
  const tracks = requests.map((request) => {
    const ids = new Set(request.map((line) => line.match(/track=(\S+)/)?.[1]).filter(Boolean));
    assert.equal(ids.size, 1, 'a request must only mention its own track');
    assert.equal(find(request, 'SUMMARY').length, 1);
    return [...ids][0];
  });
  assert.deepEqual(tracks.sort(), ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc']);

  const queued = requests.find((request) => /playback=queued/.test(find(request, 'SUMMARY')[0]));
  assert.match(find(queued, 'queue_insert')[0], /playback=queued position=1/);
  const summary = find(queued, 'SUMMARY')[0];
  const wait = number(summary, / queue_wait=([\d.]+)ms/);
  assert.ok(wait >= 55);
  const total = number(summary, /total=([\d.]+)ms/);
  assert.ok(Math.abs(total - wait - number(summary, /without_queue_wait=([\d.]+)ms/)) < 0.2);
});

test('failed and cancelled requests report the durations they accumulated', async () => {
  const outside = createMessage('g5');
  outside.member.voice.channel = null;
  const invalid = await capture(() => handlePlayRequest(client, outside, 'first song'));
  assert.match(
    find(invalid.lines, 'request_validation')[0],
    /status=failed .*reason=no-voice-channel/
  );
  assert.match(find(invalid.lines, 'SUMMARY')[0], /outcome=failure cache_hit=unknown/);

  const missing = await capture(() =>
    handlePlayRequest(client, createMessage('g5'), 'nonexistent zzz')
  );
  assert.match(find(missing.lines, 'metadata')[0], /status=failed .*attempts=2/);
  assert.match(find(missing.lines, 'SUMMARY')[0], /outcome=failure .*reason=metadata-failed/);

  const broken = await capture(() =>
    handlePlayRequest(client, createMessage('g5'), 'undownloadable song')
  );
  assert.match(find(broken.lines, 'audio_ready')[0], /ms .*status=failed attempts=1/);
  assert.match(find(broken.lines, 'SUMMARY')[0], /outcome=failure .*reason=download-failed/);

  const cancelled = await capture(async (all) => {
    const request = handlePlayRequest(client, createMessage('g6'), 'cancelled song');
    await until(() => find(all, 'metadata').length);
    stopSession(sessions.get('g6'));
    await request;
  });
  assert.equal(find(cancelled.lines, 'player_playing').length, 0);
  assert.match(
    find(cancelled.lines, 'SUMMARY')[0],
    /outcome=cancelled .*reason=session-stopped-during/
  );
});

test('disabled logging prints nothing and leaves playback and replies unchanged', async () => {
  // Lyrics of requests traced earlier could still be loading.
  for (const session of sessions.values()) stopSession(session);
  await sleep(20);
  process.env.PERF_LOGGING = 'false';
  const message = createMessage('g7', 'p silent song');
  const { lines } = await capture(async () => {
    await handleMessage(client, message);
    await until(() => sessions.get('g7')?.player.state.status === 'playing');
  });
  assert.deepEqual(lines, []);
  assert.deepEqual(message.replies, ['Finding the track…', 'Preparing the track…', '(deleted)']);
  assert.equal(sessions.get('g7').currentTrack.id, videos['silent song']);
  assert.equal(sessions.get('g7').player.listenerCount('stateChange'), 0);
  assert.equal(sessions.get('g7').connection.listenerCount('stateChange'), 0);
});
