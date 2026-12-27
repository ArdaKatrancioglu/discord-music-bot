const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { AnalysisLock } = require('../src/core/analysisLock');
const { allocateCpus, availableCpus, parseCpuList } = require('../src/core/cpuAllocation');
const { parseArguments } = require('../scripts/benchmark-embeddings');
const { watchStopSignals } = require('../scripts/lib/stopSignals');

const system = (files, parallelism = 6) =>
  availableCpus({ read: (file) => files[file] || '', parallelism });
const allowed = (list) => ({ '/proc/self/status': `Name:\tnode\nCpus_allowed_list:\t${list}\n` });

test('CPU lists do not have to be contiguous or start at zero', () => {
  assert.deepEqual(parseCpuList('0-5'), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(parseCpuList('9,2-3,7'), [2, 3, 7, 9]);
  assert.deepEqual(parseCpuList(''), []);
  assert.deepEqual(system(allowed('2-3,6-7')), { cpus: [2, 3, 6, 7], capacity: 4 });
  assert.deepEqual(system({}, 8), { cpus: null, capacity: 8 }, 'not on Linux');
});

test('CPU quotas of containers limit the capacity', () => {
  const withQuota = (files) => system({ ...allowed('0-5'), ...files }).capacity;
  assert.equal(withQuota({ '/sys/fs/cgroup/cpu.max': '250000 100000' }), 2);
  assert.equal(withQuota({ '/sys/fs/cgroup/cpu.max': '50000 100000' }), 1);
  assert.equal(withQuota({ '/sys/fs/cgroup/cpu.max': 'max 100000' }), 6);
  assert.equal(withQuota({ '/sys/fs/cgroup/cpu.max': '900000 100000' }), 6);
  const v1 = '/sys/fs/cgroup/cpu/cpu.cfs_';
  assert.equal(withQuota({ [`${v1}quota_us`]: '400000', [`${v1}period_us`]: '100000' }), 4);
  assert.equal(withQuota({ [`${v1}quota_us`]: '-1', [`${v1}period_us`]: '100000' }), 6);
});

test('workers never share a CPU or exceed the available ones', () => {
  const cpus = [1, 2, 3, 8, 9, 11];
  for (let workers = 1; workers <= 8; workers++)
    for (let threads = 1; threads <= 8; threads++)
      for (let capacity = 1; capacity <= 6; capacity++) {
        const plan = allocateCpus({ workers, threads }, { cpus, capacity });
        const used = plan.cpuSets.flat();
        assert.ok(plan.workers >= 1 && plan.threads >= 1);
        assert.equal(plan.cpuSets.length, plan.workers);
        assert.equal(used.length, plan.workers * plan.threads);
        assert.ok(used.length <= capacity);
        assert.equal(new Set(used).size, used.length);
        assert.ok(used.every((cpu) => cpus.includes(cpu)));
        assert.equal(plan.limited, plan.workers !== workers || plan.threads !== threads);
      }
  const all = { cpus, capacity: 6 };
  assert.deepEqual(allocateCpus({ workers: 1, threads: 2 }, all).cpuSets, [[9, 11]]);
  assert.deepEqual(allocateCpus({ workers: 6, threads: 1 }, all).cpuSets.length, 6);
  assert.deepEqual(allocateCpus({ workers: 2, threads: 3, affinity: false }, all).cpuSets, [
    null,
    null
  ]);
});

test('only one process holds the analysis lock, also after it was killed', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-lock-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10 }));
  const indexPath = path.join(directory, 'index.json');
  const lock = new AnalysisLock(indexPath);
  const other = spawn(process.execPath, [
    '-e',
    `const { AnalysisLock } = require(${JSON.stringify(require.resolve('../src/core/analysisLock'))});
     console.log(new AnalysisLock(${JSON.stringify(indexPath)}).tryAcquire());
     setInterval(() => {}, 1000);`
  ]);
  const [data] = await require('node:events').once(other.stdout, 'data');
  assert.equal(String(data).trim(), 'true');
  assert.equal(lock.tryAcquire(), false);
  assert.equal(await lock.acquire({ isCancelled: () => true }), false);
  let waits = 0;
  await lock.acquire({
    onWait() {
      waits++;
      other.kill('SIGKILL');
    }
  });
  assert.equal(waits, 1);
  const second = new AnalysisLock(indexPath);
  assert.equal(second.tryAcquire(), false);
  lock.release();
  assert.equal(second.tryAcquire(), true);
  second.release();
});

test('the first Ctrl+C is graceful, a repeated one and SIGTERM cancel', (t) => {
  t.mock.method(process, 'on', EventEmitter.prototype.on);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const send = (...signals) => {
    const calls = [];
    const state = watchStopSignals({
      cancel: () => calls.push('cancel'),
      onStop: ({ isGraceful }) => calls.push(isGraceful ? 'graceful' : 'now')
    });
    for (const [signal, at] of signals) {
      now = at;
      process.emit(signal, signal);
    }
    state.dispose();
    assert.equal(process.listenerCount('SIGTERM'), 0);
    return [state.exitCode, ...calls];
  };
  assert.deepEqual(send(['SIGINT', 0]), [130, 'graceful']);
  assert.deepEqual(send(['SIGINT', 0], ['SIGINT', 5]), [130, 'graceful'], 'the copy sent by npm');
  assert.deepEqual(send(['SIGINT', 0], ['SIGINT', 3000]), [130, 'graceful', 'cancel']);
  assert.deepEqual(send(['SIGTERM', 0]), [143, 'now', 'cancel']);
});

test('benchmark options are validated', () => {
  const config = { workers: 1, threads: 2 };
  assert.deepEqual(parseArguments([], config).configs, [{ workers: 1, threads: 2 }]);
  assert.equal(parseArguments(['--configs', 'all'], config).configs.length, 7);
  assert.equal(parseArguments(['--tracks', '0'], config).tracks, 0);
  assert.throws(() => parseArguments(['--configs', '2x'], config), /2x/);
  assert.throws(() => parseArguments(['--tracks', 'many'], config), /--tracks/);
});
