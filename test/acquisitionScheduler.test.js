const test = require('node:test');
const assert = require('node:assert/strict');
const { AcquisitionScheduler } = require('../src/services/acquisitionScheduler');
const { parseRetryAfter } = require('../src/services/downloadService');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const limited = (retryAfterMs = 0) => ({ kind: 'rate-limited', retryAfterMs });
const transient = { kind: 'transient' };
const create = (options) =>
  new AcquisitionScheduler({
    minIntervalMs: 0,
    retryBaseMs: 20,
    rateLimitBaseMs: 40,
    classify: (error) => error.verdict || { kind: 'permanent' },
    ...options
  });
const fail = (verdict) => Object.assign(new Error('failed'), { verdict });

// Runs `count` tasks and reports when each started and how many overlapped.
async function measure(scheduler, count, durationMs) {
  const starts = [];
  let active = 0;
  let peak = 0;
  await Promise.all(
    Array.from({ length: count }, (_, index) =>
      scheduler.run(`track-${index}`, async () => {
        starts.push(performance.now());
        peak = Math.max(peak, ++active);
        await sleep(durationMs);
        active--;
      })
    )
  );
  return { peak, gaps: starts.slice(1).map((at, index) => at - starts[index]) };
}

test('the defaults are two tasks at once and 500 ms between starts, in real time', async () => {
  const { peak, gaps } = await measure(new AcquisitionScheduler(), 5, 50);
  assert.ok(gaps.every((gap) => gap >= 500), `gaps ${gaps.map(Math.round)}`);
  // Short tasks never overlap here, so the interval is what holds them back.
  assert.equal(peak, 1);
});

test('concurrency is limited independently of the interval', async () => {
  for (const concurrency of [1, 2, 4]) {
    const { peak, gaps } = await measure(create({ concurrency, minIntervalMs: 20 }), 10, 120);
    assert.equal(peak, concurrency);
    assert.ok(gaps.every((gap) => gap >= 20), `gaps ${gaps.map(Math.round)}`);
  }
});

test('one key runs once for all its waiters and can run again afterwards', async () => {
  const scheduler = create();
  let runs = 0;
  const task = async () => {
    await sleep(10);
    return ++runs;
  };
  const results = await Promise.all([1, 2, 3].map(() => scheduler.run('same', task)));
  assert.deepEqual(results.map(({ value }) => value), [1, 1, 1]);
  assert.deepEqual(results.map(({ shared }) => shared), [false, true, true]);
  assert.equal((await scheduler.run('same', task)).value, 2);
});

test('requests take turns, so a single song does not wait for a whole playlist', async () => {
  const scheduler = create({ concurrency: 1 });
  const order = [];
  const add = (key, group) =>
    scheduler.run(
      key,
      async () => {
        order.push(key);
        await sleep(2);
      },
      { group }
    );
  await Promise.all([add('a1', 'a'), add('a2', 'a'), add('a3', 'a'), add('b1', 'b'), add('b2', 'b')]);
  assert.deepEqual(order, ['a1', 'b1', 'a2', 'b2', 'a3']);
});

test('playback takes places away from the queue and gives them back', async () => {
  let playback = 2;
  const scheduler = create({ foregroundCount: () => playback });
  let started = 0;
  const task = async () => {
    started++;
    await sleep(20);
  };
  const all = Promise.all([scheduler.run('a', task), scheduler.run('b', task)]);
  await sleep(30);
  assert.equal(started, 0);
  playback = 1;
  scheduler.pump();
  assert.equal(started, 1);
  playback = 0;
  scheduler.pump();
  assert.equal(started, 2);
  await all;
});

test('temporary failures are retried with a growing delay, and only so often', async () => {
  const scheduler = create({ random: () => 1 });
  const at = [];
  let stats;
  await assert.rejects(
    scheduler.run(
      'x',
      async () => {
        at.push(performance.now());
        throw fail(transient);
      },
      { onSettled: (result) => (stats = result) }
    ),
    /failed/
  );
  assert.equal(at.length, 4, 'one run and three retries');
  const gaps = at.slice(1).map((time, index) => time - at[index]);
  [20, 40, 80].forEach((delay, index) => assert.ok(gaps[index] >= delay, `gaps ${gaps}`));
  assert.equal(stats.retries, 3);
});

test('refusals are final', async () => {
  let runs = 0;
  await assert.rejects(
    create().run('x', async () => {
      runs++;
      throw fail();
    })
  );
  assert.equal(runs, 1);
});

test('a rate limit pauses every start for as long as the provider asks', async () => {
  const scheduler = create({ concurrency: 1 });
  let limitedAt;
  let first = true;
  const later = [];
  const [result] = await Promise.all([
    scheduler.run('a', async () => {
      if (!first) return 'ok';
      first = false;
      limitedAt = performance.now();
      throw fail(limited(200));
    }),
    ...['b', 'c'].map((key) => scheduler.run(key, async () => later.push(performance.now())))
  ]);
  assert.equal(result.value, 'ok');
  assert.equal(result.rateLimits, 1);
  assert.ok(later.every((at) => at - limitedAt >= 200), 'other tracks wait as well');
});

test('a pause that is too long, or limits that do not end, stop the queue instead', async () => {
  for (const [options, wait] of [
    [{ maxPauseMs: 1000 }, 60_000],
    [{ maxRetries: 2, rateLimitBaseMs: 1 }, 0]
  ]) {
    const scheduler = create({ concurrency: 1, ...options });
    let runs = 0;
    const results = await Promise.allSettled(
      Array.from({ length: 50 }, (_, index) =>
        scheduler.run(`t${index}`, async () => {
          runs++;
          throw fail(limited(wait));
        })
      )
    );
    assert.ok(results.every(({ status }) => status === 'rejected'));
    assert.ok(runs <= 3, `${runs} requests were sent`);
    assert.equal(scheduler.queue.length, 0);
    assert.equal(scheduler.entries.size, 0);
  }
});

test('cancelling removes waiting tasks but not those somebody else needs', async () => {
  const scheduler = create({ concurrency: 1 });
  const ran = [];
  const add = (key, signal) =>
    scheduler.run(
      key,
      async () => {
        ran.push(key);
        await sleep(20);
      },
      { signal }
    );
  const controller = new AbortController();
  const cancelled = [add('a', controller.signal), add('b', controller.signal), add('c', controller.signal)];
  const other = add('c');
  controller.abort();
  for (const { reason } of await Promise.allSettled(cancelled)) assert.equal(reason.cancelled, true);
  await other;
  assert.deepEqual(ran, ['a', 'c'], 'b was never started');
  await assert.rejects(add('d', controller.signal), { cancelled: true });
});

test('Retry-After is read as seconds or as a date', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(parseRetryAfter('HTTP Error 429 (Retry-After: 30)', now), 30_000);
  assert.equal(parseRetryAfter('retry-after: Thu, 01 Jan 2026 00:01:00 GMT\n', now), 60_000);
  assert.equal(parseRetryAfter('HTTP Error 429: Too Many Requests', now), 0);
});
