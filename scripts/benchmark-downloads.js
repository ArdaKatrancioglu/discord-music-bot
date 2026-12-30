// Measures playlist downloads through the real workflow (Discord message to finished ZIP) with a
// simulated provider: no network, no real library. See scripts/download-harness.js.
//
//   node scripts/benchmark-downloads.js [--scale 10] [--sizes 1,10,30,100] [--concurrency 1,2,3,4]
//
// Acquisitions take 2 to 5 simulated seconds and starts are 500 simulated milliseconds apart. All
// times are divided by --scale while running and multiplied again for the report, except the time
// for the archive, which is reported as measured. It does not include the conversion to MP3.
const { fork } = require('node:child_process');
const os = require('node:os');

const TRACK_BYTES = 2 * 1024 * 1024;
const SCENARIOS = { missing: 0, mixed: 0.4, library: 1 }; // Share of tracks in the library.

function option(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? fallback : process.argv[index + 1];
}

async function runOne({ size, concurrency, scenario, scale }) {
  const log = console.log;
  console.log = () => {};
  process.env.DOWNLOAD_ACQUISITION_CONCURRENCY = String(concurrency);
  require('./test-env');
  const harness = require('./download-harness');
  const { scheduler } = require('../src/services/trackAcquisitionService');
  const { getAnalyticsSnapshot } = require('../src/services/analyticsService');
  const { monitorEventLoopDelay } = require('node:perf_hooks');
  scheduler.minIntervalMs = 500 / scale;
  const local = Math.round(size * SCENARIOS[scenario]);
  const ids = Array.from({ length: size }, (_, index) => `bench${String(index).padStart(6, '0')}`);
  for (const [index, id] of ids.entries()) {
    const title = `Track ${index}`;
    if (index < local)
      await harness.addLibraryTrack({ id, title, artist: 'Artist', size: TRACK_BYTES });
    // The same durations in every run: 2.0 to 5.0 seconds, evenly spread.
    const seconds = 2 + ((index * 7) % 13) / 4;
    harness.videos.set(id, { title, size: TRACK_BYTES, durationMs: (seconds * 1000) / scale });
  }
  harness.playlists.set('PLbenchmark0', { title: 'Benchmark', ids });
  await harness.start();
  const memoryBefore = process.memoryUsage().rss;
  let peak = memoryBefore;
  const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 10);
  const loop = monitorEventLoopDelay({ resolution: 5 });
  loop.enable();
  const user = harness.createUser();
  await user.say('download https://www.youtube.com/playlist?list=PLbenchmark0');
  const result = await user.result(undefined, 300_000);
  loop.disable();
  clearInterval(sampler);
  if (result.fields.Tracks !== String(size)) throw new Error(result.description);
  await harness.sleep(20);
  const batch = getAnalyticsSnapshot().recentEvents.findLast(({ type }) => type === 'download-batch');
  await harness.stop();
  const preparation = (batch.totalMs - batch.archiveMs) * scale + batch.archiveMs;
  const acquired = Math.max(1, batch.acquired);
  process.send({
    tracks: size,
    scenario,
    concurrency,
    'total s': +(preparation / 1000).toFixed(1),
    'tracks/min': +((size / preparation) * 60_000).toFixed(1),
    'effective conc.': +batch.effectiveConcurrency.toFixed(2),
    'avg wait s': +((batch.queueWaitMs * scale) / acquired / 1000).toFixed(1),
    'zip ms': Math.round(batch.archiveMs),
    'zip MB': Math.round(batch.archiveBytes / 1024 ** 2),
    'rss +MB': Math.round((peak - memoryBefore) / 1024 ** 2),
    'loop p99 ms': +(loop.percentile(99) / 1e6).toFixed(1)
  });
  console.log = log;
}

async function main() {
  const scale = Number(option('scale', 10));
  const list = (name, fallback) => option(name, fallback).split(',').map(Number);
  const jobs = [];
  for (const size of list('sizes', '1,10,30,100'))
    for (const scenario of Object.keys(SCENARIOS))
      for (const concurrency of list('concurrency', '1,2,3,4')) {
        // Concurrency only matters for tracks that have to be acquired.
        if (scenario !== 'missing' && concurrency !== 2) continue;
        jobs.push({ size, scenario, concurrency, scale });
      }
  // The runs mostly wait for timers, so a few can share the machine. The longest go first.
  const order = [...jobs].sort((a, b) => b.size / b.concurrency - a.size / a.concurrency);
  const rows = new Map();
  const worker = async () => {
    for (let job = order.shift(); job; job = order.shift()) {
      const child = fork(__filename, ['--job', JSON.stringify(job)]);
      const row = await new Promise((resolve, reject) => {
        child.once('message', resolve);
        child.once('exit', () => reject(new Error(`Run failed: ${JSON.stringify(job)}`)));
      });
      child.kill();
      rows.set(jobs.indexOf(job), row);
    }
  };
  const workers = Math.max(1, Math.min(4, Math.floor(os.availableParallelism() / 2)));
  await Promise.all(Array.from({ length: workers }, worker));
  console.table(jobs.map((_, index) => rows.get(index)));
}

const job = option('job', null);
(job ? runOne(JSON.parse(job)).then(() => setTimeout(() => process.exit(0), 50)) : main()).catch((error) => {
  console.error(error);
  process.exit(1);
});
