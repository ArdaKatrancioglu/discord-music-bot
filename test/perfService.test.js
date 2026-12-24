const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  NOOP_TRACE,
  PlayTrace,
  attachTrace,
  cancelQueuedTraces,
  createTrace,
  measureAudioResource,
  takeTrace,
  watchPlayback,
  watchVoiceReady
} = require('../src/services/perfService');

function fakeTrace(receivedAt = 0) {
  const clock = { time: receivedAt };
  const lines = [];
  const trace = new PlayTrace({
    receivedAt,
    now: () => clock.time,
    write: (line) => lines.push(line)
  });
  const find = (stage) => lines.filter((line) => line.split(/\s+/)[1] === stage);
  return { clock, lines, trace, find };
}

function fakeMachine(status) {
  const machine = new EventEmitter();
  machine.state = { status };
  machine.move = (state) => {
    const old = machine.state;
    machine.state = state;
    machine.emit('stateChange', old, state);
  };
  return machine;
}

test('stages report their own duration and cumulative time, also when they overlap', () => {
  const { clock, trace, find } = fakeTrace(1000);
  clock.time = 1010;
  const endOuter = trace.start('outer');
  clock.time = 1020;
  const endInner = trace.start('inner');
  clock.time = 1050;
  endOuter();
  clock.time = 1062.5;
  endInner();
  endInner();
  assert.match(find('outer')[0], /40\.0 ms {2}elapsed=50\.0ms status=ok/);
  assert.match(find('inner')[0], /42\.5 ms {2}elapsed=62\.5ms status=ok/);
  assert.equal(find('inner').length, 1);
  trace.finish('playing');
  trace.finish('failure');
  assert.match(find('SUMMARY')[0], /total=62\.5ms outcome=playing/);
  assert.equal(find('SUMMARY').length, 1);
});

test('measure uses real monotonic time and preserves results and errors', async () => {
  const lines = [];
  const trace = new PlayTrace({ write: (line) => lines.push(line) });
  const value = {};
  const started = performance.now();
  const result = await trace.measure(
    'slow',
    () => new Promise((resolve) => setTimeout(resolve, 30, value))
  );
  const wall = performance.now() - started;
  assert.equal(result, value);
  const logged = Number(lines[0].match(/([\d.]+) ms/)[1]);
  assert.ok(logged >= 28 && logged <= wall + 0.1, `${logged} should be within 28..${wall}`);

  const error = Object.assign(new Error('https://secret.example/?token=abc'), { code: 'EFAIL' });
  await assert.rejects(
    trace.measure('async_failure', () => Promise.reject(error)),
    (e) => e === error
  );
  assert.throws(
    () =>
      trace.measure('sync_failure', () => {
        throw error;
      }),
    (e) => e === error
  );
  assert.match(lines[1], /async_failure .* ms .*status=failed error=EFAIL/);
  assert.match(lines[2], /sync_failure .* ms .*status=failed error=EFAIL/);
  assert.doesNotMatch(lines.join('\n'), /secret|token|abc/);
});

test('logging is off unless PERF_LOGGING is true, and the disabled trace is a passthrough', () => {
  const previous = process.env.PERF_LOGGING;
  try {
    for (const value of [undefined, 'false', '']) {
      if (value === undefined) delete process.env.PERF_LOGGING;
      else process.env.PERF_LOGGING = value;
      assert.equal(createTrace(), NOOP_TRACE);
    }
    process.env.PERF_LOGGING = 'true';
    assert.ok(createTrace() instanceof PlayTrace);
    assert.notEqual(createTrace().id, createTrace().id);
  } finally {
    if (previous === undefined) delete process.env.PERF_LOGGING;
    else process.env.PERF_LOGGING = previous;
  }
  const value = {};
  assert.equal(
    NOOP_TRACE.measure('x', () => value),
    value
  );
  const track = {};
  attachTrace(track, NOOP_TRACE);
  assert.equal(takeTrace(track), NOOP_TRACE);
  const player = fakeMachine('idle');
  watchPlayback(NOOP_TRACE, { player });
  assert.equal(player.listenerCount('stateChange'), 0);
  for (const method of Object.getOwnPropertyNames(PlayTrace.prototype)) {
    if (['constructor', 'log'].includes(method)) continue;
    assert.equal(typeof NOOP_TRACE[method], 'function', `${method} is missing when disabled`);
  }
});

test('queued playback separates waiting time and cancelled queue entries are summarized', () => {
  const played = fakeTrace();
  const track = { id: 'track-1' };
  attachTrace(track, played.trace);
  played.clock.time = 100;
  played.trace.markQueued(false);
  played.clock.time = 5100;
  const trace = takeTrace(track);
  assert.equal(trace, played.trace);
  assert.equal(takeTrace(track), NOOP_TRACE, 'loop replays are not attributed to the request');
  trace.markDequeued();
  played.clock.time = 5150;
  trace.finish('playing');
  assert.match(played.find('queue_wait')[0], /5000\.0 ms/);
  assert.match(
    played.find('SUMMARY')[0],
    /total=5150\.0ms .*playback=queued queue_wait=5000\.0ms total_without_queue_wait=150\.0ms track=track-1/
  );

  const stopped = fakeTrace();
  const other = { id: 'track-2' };
  attachTrace(other, stopped.trace);
  stopped.trace.markQueued(false);
  stopped.clock.time = 40;
  cancelQueuedTraces([{ id: 'untraced' }, other], 'session-stopped');
  assert.match(stopped.find('queue_wait')[0], /40\.0 ms .*status=cancelled reason=session-stopped/);
  assert.match(stopped.find('SUMMARY')[0], /outcome=cancelled/);
});

test('voice readiness is measured for every waiting request through one listener', () => {
  const connection = fakeMachine('signalling');
  const first = fakeTrace();
  const second = fakeTrace();
  watchVoiceReady(first.trace, connection);
  first.clock.time = 50;
  watchVoiceReady(second.trace, connection);
  assert.equal(connection.listenerCount('stateChange'), 1);
  connection.move({ status: 'connecting' });
  first.clock.time = 180;
  second.clock.time = 130;
  connection.move({ status: 'ready' });
  assert.match(first.find('voice_ready')[0], /180\.0 ms .*status=ok/);
  assert.match(second.find('voice_ready')[0], /130\.0 ms .*status=ok/);
  assert.equal(connection.listenerCount('stateChange'), 0);

  const ready = fakeTrace();
  watchVoiceReady(ready.trace, connection);
  assert.match(ready.find('voice_ready')[0], /status=skipped reason=already-ready/);

  const destroyed = fakeTrace();
  const broken = fakeMachine('connecting');
  watchVoiceReady(destroyed.trace, broken);
  broken.move({ status: 'destroyed' });
  assert.match(destroyed.find('voice_ready')[0], /status=cancelled/);
});

test('playback distinguishes playing, an unready voice connection, failure and cancellation', () => {
  function play({ voice = 'ready' } = {}) {
    const fake = fakeTrace();
    const state = { current: true };
    const player = fakeMachine('idle');
    const connection = fakeMachine(voice);
    const resource = {};
    watchPlayback(fake.trace, { player, connection, resource, isCurrent: () => state.current });
    player.move({ status: 'buffering', resource });
    return { ...fake, state, player, connection, resource };
  }
  const listeners = ({ player, connection }) =>
    player.listenerCount('stateChange') + connection.listenerCount('stateChange');

  const ok = play();
  ok.clock.time = 134;
  ok.player.move({ status: 'playing', resource: ok.resource });
  assert.match(ok.find('player_playing')[0], /134\.0 ms .*status=ok voice_ready=true/);
  assert.match(ok.find('SUMMARY')[0], /total=134\.0ms outcome=playing/);
  assert.equal(listeners(ok), 0);

  const early = play({ voice: 'connecting' });
  early.clock.time = 20;
  early.player.move({ status: 'playing', resource: early.resource });
  assert.match(early.find('SUMMARY')[0], /total=20\.0ms .*voice_ready=false/);
  early.player.move({ status: 'autopaused', resource: early.resource });
  early.clock.time = 200;
  early.connection.move({ status: 'ready' });
  assert.equal(early.find('playing_voice_wait').length, 0);
  early.clock.time = 210;
  early.player.move({ status: 'playing', resource: early.resource });
  assert.match(early.find('playing_voice_wait')[0], /190\.0 ms {2}elapsed=210\.0ms status=ok/);
  assert.equal(listeners(early), 0);

  const failed = play();
  failed.clock.time = 5;
  failed.player.move({ status: 'idle' });
  assert.match(failed.find('player_playing')[0], /5\.0 ms .*status=failed/);
  assert.match(failed.find('SUMMARY')[0], /outcome=failure/);
  assert.equal(listeners(failed), 0);

  // The voice library lets a stopped, buffering resource reach Playing to send trailing silence.
  const skipped = play();
  skipped.state.current = false;
  skipped.player.move({ status: 'playing', resource: skipped.resource });
  assert.match(skipped.find('player_playing')[0], /status=cancelled/);
  assert.match(skipped.find('SUMMARY')[0], /outcome=cancelled/);
});

test('the process spawned while creating an audio resource is reported as FFmpeg startup', () => {
  const { spawn } = require('node:child_process');
  const real = fakeTrace();
  const child = measureAudioResource(real.trace, () => spawn(process.execPath, ['--version']));
  assert.ok(child.pid);
  assert.match(real.find('ffmpeg_init')[0], /status=ok/);
  assert.match(real.find('audio_resource_create')[0], /status=ok/);

  const none = fakeTrace();
  measureAudioResource(none.trace, () => ({}));
  assert.match(none.find('ffmpeg_init')[0], /status=skipped/);

  const broken = fakeTrace();
  assert.throws(() =>
    measureAudioResource(broken.trace, () => {
      throw new Error('no pipeline');
    })
  );
  assert.match(broken.find('audio_resource_create')[0], /status=failed/);
  assert.match(broken.find('SUMMARY')[0], /outcome=failure/);
});
