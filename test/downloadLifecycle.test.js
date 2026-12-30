// What happens to the archives: how long they stay, who may remove them and what is never touched.
// Real files, real HTTP transfers and a real SQLite database, all in temporary directories.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'download-lifecycle-'));
process.env.DOWNLOAD_DIR = path.join(root, 'archives');
const harness = require('../scripts/download-harness');
const { scheduler } = require('../src/services/trackAcquisitionService');
const { getAnalyticsSnapshot } = require('../src/services/analyticsService');
const { DownloadRepository } = require('../src/database/downloadRepository');
const { directoryProblem, getStorageUsage } = require('../src/services/downloadStorage');
const { config, createUser, downloadHttp, musicDir, request, sleep, videos } = harness;
const { runCleanup } = downloadHttp;

const BIG = 24 * 1024 * 1024; // More than the socket buffers of both sides hold.
const archives = process.env.DOWNLOAD_DIR;
const parts = path.join(archives, '.parts'); // Of earlier versions.
const defaults = { ...config };
const repository = () => new DownloadRepository();
const newestRow = () =>
  harness.getDatabase().prepare('SELECT * FROM download_requests ORDER BY id DESC LIMIT 1').get();
const archiveOf = (row) => path.join(archives, row.archive_path);
const later = (ms) => new Date(Date.now() + ms);
const age = (file, hours) => {
  const time = new Date(Date.now() - hours * 3600_000);
  fs.utimesSync(file, time, time);
};

test.before(async () => {
  scheduler.minIntervalMs = 1;
  await harness.addLibraryTrack({ id: 'bigbigbig01', title: 'Big', artist: 'Band', size: BIG });
  await harness.addLibraryTrack({ id: 'smallsmall1', title: 'Small', artist: 'Band' });
  await harness.start();
});
test.after(async () => {
  await harness.stop();
  fs.rmSync(root, { recursive: true, force: true });
});
test.beforeEach((t) => {
  Object.assign(config, defaults, { httpPort: 0 });
  for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, () => {});
});

async function prepare(id = 'smallsmall1') {
  const user = createUser(`user-${Math.random()}`);
  await user.say(`download https://youtu.be/${id}`);
  const result = await user.result();
  assert.equal(result.title, 'Download ready', result.description);
  return { ...result, row: newestRow() };
}

// A client that receives the headers and then reads only when told to.
function openSlowly(pathname) {
  return new Promise((resolve, reject) => {
    const { port } = harness.server.address();
    const req = http.get({ port, path: pathname, agent: false }, (res) => {
      res.pause();
      const closed = new Promise((done) => {
        res.on('close', () => done(res.complete));
        res.on('error', () => {});
      });
      resolve({
        status: res.statusCode,
        closed,
        res,
        async readAll() {
          let size = 0;
          res.on('data', (chunk) => (size += chunk.length));
          res.resume();
          await closed;
          return size;
        }
      });
    });
    req.on('error', reject);
  });
}
async function until(condition, what, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await sleep(10);
  }
}

test('ten minutes start when the archive is ready, and cleanup respects them', async () => {
  videos.set('slowtoget01', { title: 'Slow', durationMs: 300 });
  const { row, path: link } = await prepare('slowtoget01');
  assert.ok(Date.parse(row.ready_at) - Date.parse(row.created_at) >= 300);
  assert.equal(Date.parse(row.expires_at) - Date.parse(row.ready_at), 600_000);

  await runCleanup();
  await runCleanup({ now: new Date(Date.parse(row.expires_at) - 1000) });
  assert.ok(fs.existsSync(archiveOf(row)), 'kept until the last second');
  assert.equal((await request(link)).status, 200);
  await until(() => !downloadHttp.hasActiveTransfer(row.id), 'the end of the transfer');
  await runCleanup({ now: new Date(Date.parse(row.expires_at) + 1000) });
  assert.ok(!fs.existsSync(archiveOf(row)));
});

test('the folder of a request has everything it made, and goes as a whole with the link', async () => {
  const before = fs.readdirSync(archives);
  const user = createUser('some.user');
  await user.say('download https://youtu.be/smallsmall1');
  const { path: link } = await user.result();
  const row = newestRow();
  const [folder, ...others] = fs.readdirSync(archives).filter((name) => !before.includes(name));
  assert.equal(others.length, 0);
  assert.match(folder, /^_temp_download_some\.user_\d{13}$/);
  const contents = () => fs.readdirSync(path.join(archives, folder)).sort();
  const expected = [`music-download-${row.id}-1.mp3`, `music-download-${row.id}.zip`];
  assert.deepEqual(contents(), expected);

  await runCleanup({ now: new Date(Date.parse(row.expires_at) - 1000) });
  for (const name of expected) age(path.join(archives, folder, name), 5);
  await runCleanup();
  assert.deepEqual(contents(), expected, 'complete until the link expires');
  await runCleanup({ now: new Date(Date.parse(row.expires_at) + 1000) });
  assert.ok(!fs.existsSync(path.join(archives, folder)));
  assert.equal((await request(link)).status, 410);
});

test('a cancelled request leaves no folder', async () => {
  const before = fs.readdirSync(archives);
  const user = createUser('changedmind');
  harness.conversions.durationMs = 200;
  try {
    const sent = await user.say('download https://youtu.be/smallsmall1');
    await until(() => harness.conversions.active, 'the conversion');
    await user.say('download cancel');
    assert.equal((await user.result(sent)).description, 'Download cancelled.');
  } finally {
    harness.conversions.durationMs = 0;
  }
  assert.deepEqual(fs.readdirSync(archives), before);
});

test('an expired archive disappears by itself and the link keeps saying that it expired', async () => {
  config.tokenTtlSeconds = 1;
  await downloadHttp.startDownloadMaintenance({ intervalMs: 50 });
  try {
    const { row, path: link } = await prepare();
    const before = getAnalyticsSnapshot().downloadFeature.httpExpired;
    await sleep(300);
    assert.equal((await request(link)).status, 200, 'several cleanups later it still works');
    await sleep(Math.max(0, Date.parse(row.expires_at) - Date.now()) + 1);
    assert.equal((await request(link)).status, 410);
    await until(() => !fs.existsSync(archiveOf(row)), 'the scheduled cleanup');
    assert.equal((await request(link)).status, 410, 'also after the archive is gone');
    assert.equal(getAnalyticsSnapshot().downloadFeature.httpExpired, before + 2);

    await runCleanup({ now: later(25 * 3600_000) });
    assert.equal((await request(link)).status, 404, 'forgotten after a day');
  } finally {
    downloadHttp.stopDownloadMaintenance();
  }
});

test('an exhausted archive goes only after its running transfers finished undisturbed', async () => {
  const { row, path: link } = await prepare('bigbigbig01');
  const slow = await openSlowly(link);
  for (let index = 0; index < 4; index++) assert.equal((await request(link)).status, 200);
  assert.equal((await request(link)).status, 429, 'five requests in total');
  await runCleanup();
  await runCleanup({ now: later(11 * 60_000) });
  assert.ok(fs.existsSync(archiveOf(row)), 'neither limit nor expiry interrupts a transfer');

  assert.equal(await slow.readAll(), row.archive_size, 'the slow client got everything');
  await until(() => !downloadHttp.hasActiveTransfer(row.id), 'the end of the transfer');
  await runCleanup();
  assert.ok(!fs.existsSync(archiveOf(row)));
  assert.equal((await request(link)).status, 429, 'still the same answer');
});

test('stalled, endless and aborted transfers let go of the archive', async () => {
  const { row, path: link } = await prepare('bigbigbig01');
  const freed = () => until(() => !downloadHttp.hasActiveTransfer(row.id), 'the transfer to end');

  config.transferIdleMs = 150;
  const stalled = await openSlowly(link);
  await freed();
  stalled.res.resume();
  assert.equal(await stalled.closed, false, 'the client sees an incomplete download');

  config.transferIdleMs = defaults.transferIdleMs;
  config.transferMaxMs = 300;
  const endless = await openSlowly(link);
  const trickle = setInterval(() => endless.res.read(1024), 10);
  await freed();
  clearInterval(trickle);
  endless.res.destroy();

  config.transferMaxMs = defaults.transferMaxMs;
  const aborted = await openSlowly(link);
  aborted.res.destroy();
  await freed();
  assert.equal(repository().findById(row.id).accepted_requests, 3, 'each one counted');
  await runCleanup({ now: later(11 * 60_000) });
  assert.ok(!fs.existsSync(archiveOf(row)));
});

test('a client that does not read cannot hold up a shutdown', async () => {
  const { path: link } = await prepare('bigbigbig01');
  const slow = await openSlowly(link);
  const startedAt = Date.now();
  await downloadHttp.stopDownloadHttpServer({ graceMs: 200 });
  assert.ok(Date.now() - startedAt < 2000);
  slow.res.destroy();
  await harness.start();
});

test('a request in progress keeps its row and files however old they are', async () => {
  videos.set('verylongone', { title: 'Long', durationMs: 200 });
  const user = createUser('patient');
  await user.say('download https://youtu.be/verylongone');
  const { id } = newestRow();
  const folder = fs.readdirSync(archives).find((name) => name.startsWith('_temp_download_patient_'));
  const part = path.join(archives, folder, `music-download-${id}.zip.part`);
  fs.writeFileSync(part, 'being written');
  await runCleanup({ now: later(5 * 3600_000) });
  await runCleanup({ startup: true });
  assert.ok(fs.existsSync(part));
  assert.equal((await user.result()).title, 'Download ready');
});

test('only files of the service are removed, and only orphans', async () => {
  const { row } = await prepare();
  const mine = [
    path.join(archives, 'music-download-900001.zip'),
    path.join(parts, 'music-download-900002.zip')
  ];
  const foreign = ['holiday.zip', '2024.zip', 'song.webm', 'music-download-1.zip.bak'].map((name) =>
    path.join(archives, name)
  );
  fs.mkdirSync(parts);
  for (const file of [...mine, ...foreign]) fs.writeFileSync(file, 'x');

  await runCleanup();
  assert.ok(mine.every(fs.existsSync), 'too young: another process might be writing');
  for (const file of [...mine, ...foreign]) age(file, 3);
  assert.equal((await runCleanup()).orphansRemoved, 2);
  assert.ok(!mine.some(fs.existsSync));
  assert.ok(foreign.every(fs.existsSync), 'foreign files stay');
  assert.ok(fs.existsSync(archiveOf(row)), 'the archive of a valid link stays');
  for (const file of foreign) fs.rmSync(file);

  // A damaged database must not turn cleanup against other files.
  const victim = path.join(musicDir, 'victim.webm');
  fs.writeFileSync(victim, 'music');
  for (const stored of [victim, `../../${path.basename(victim)}`, 'song.webm']) {
    const id = repository().create({
      traceId: 't',
      userId: 'u',
      username: 'n',
      token: `${stored}-token`,
      maxRequests: 1
    });
    const past = new Date(0);
    repository().markReady(id, {
      archivePath: stored,
      archiveFilename: 'x.zip',
      archiveSize: 5,
      readyAt: past,
      expiresAt: past
    });
  }
  await runCleanup();
  assert.ok(fs.existsSync(victim));
});

test('unsafe locations are recognized, also behind a link, and never cleaned', async () => {
  const dataRoot = path.dirname(musicDir);
  const unsafe = {
    root: path.parse(root).root,
    'the data directory': dataRoot,
    'above the data directory': path.dirname(dataRoot),
    'the music directory': musicDir,
    'inside the music directory': path.join(musicDir, 'zips'),
    'the cache': path.join(dataRoot, 'cache'),
    'the application': process.cwd()
  };
  for (const [name, directory] of Object.entries(unsafe)) assert.ok(directoryProblem(directory), name);
  assert.equal(directoryProblem(path.join(dataRoot, 'downloads')), null, 'the default is fine');
  assert.equal(directoryProblem(archives), null);

  const link = path.join(root, 'innocent');
  fs.symlinkSync(musicDir, link, 'junction');
  assert.ok(directoryProblem(link));
  assert.ok(directoryProblem(path.join(link, 'new-directory')));

  const bait = path.join(musicDir, 'music-download-7.zip');
  fs.writeFileSync(bait, 'x');
  age(bait, 5);
  const before = fs.readdirSync(musicDir);
  for (const directory of [musicDir, link]) {
    process.env.DOWNLOAD_DIR = directory;
    try {
      assert.ok((await runCleanup({ startup: true })).refused);
      const user = createUser('unlucky');
      await user.say('download small');
      assert.match((await user.result()).description, /not configured/);
    } finally {
      process.env.DOWNLOAD_DIR = archives;
    }
  }
  assert.deepEqual(fs.readdirSync(musicDir), before);
});

test('simultaneous archives cannot exceed the storage limit together', async () => {
  await runCleanup({ now: later(3600_000) });
  assert.equal(await getStorageUsage(), 0);
  const size = 900_000;
  const users = [];
  for (let index = 0; index < 6; index++) {
    await harness.addLibraryTrack({ id: `storage000${index}`, title: `Storage ${index}`, size });
    users.push(createUser(`storage-${index}`));
  }
  // Room for two: a request needs space for its MP3 and for its archive.
  config.maxStorageBytes = 3_850_000;
  await Promise.all(users.map((user, i) => user.say(`download https://youtu.be/storage000${i}`)));
  const results = await Promise.all(users.map((user) => user.result()));
  assert.equal(results.filter(({ title }) => title === 'Download ready').length, 2);
  assert.equal(results.filter(({ description }) => /out of download space/.test(description)).length, 4);
  assert.ok((await getStorageUsage()) <= config.maxStorageBytes);

  await runCleanup({ now: later(3600_000) });
  assert.equal((await prepare('storage0005')).title, 'Download ready', 'reservations are returned');
});

test('a bot killed while writing an archive leaves nothing after its restart', () => {
  const library = path.join(root, 'crashed');
  const env = {
    ...process.env,
    MUSIC_INDEX_PATH: path.join(library, 'index.json'),
    DOWNLOAD_DIR: path.join(library, 'downloads'),
    NODE_OPTIONS: ''
  };
  const run = (body) => {
    const script = `const fs = require('fs'); const path = require('path');
      const harness = require('./scripts/download-harness');
      (async () => { ${body} })();`;
    try {
      const output = execFileSync(process.execPath, ['-e', script], { env, encoding: 'utf8' });
      return JSON.parse(output.trim().split('\n').at(-1));
    } catch (error) {
      return { killed: error.signal || error.status, stderr: error.stderr };
    }
  };
  const died = run(`
    await harness.addLibraryTrack({ id: 'keptkeptke1', title: 'Kept' });
    await harness.addLibraryTrack({ id: 'hugehugehu1', title: 'Huge', size: 300e6 });
    await harness.start();
    const user = harness.createUser();
    await user.say('download https://youtu.be/keptkeptke1');
    await user.result();
    const root = process.env.DOWNLOAD_DIR;
    const known = fs.readdirSync(root);
    setInterval(() => {
      const folder = fs.readdirSync(root).find((name) => !known.includes(name));
      if (folder && fs.readdirSync(path.join(root, folder)).length) process.kill(process.pid, 'SIGKILL');
    }, 1);
    await user.say('download https://youtu.be/hugehugehu1');
  `);
  assert.ok(died.killed, died.stderr);
  const folders = () => fs.readdirSync(path.join(library, 'downloads')).sort();
  const [kept, interrupted] = folders();
  const leftovers = fs.readdirSync(path.join(library, 'downloads', interrupted));
  assert.equal(leftovers.length, 1, 'the crash left a partial file');
  const music = fs.readdirSync(path.join(library, 'music'));

  const restarted = run(`
    const rows = () => harness.getDatabase().prepare('SELECT status FROM download_requests ORDER BY id').all().map((row) => row.status);
    const before = rows();
    await harness.start();
    await harness.downloadHttp.startDownloadMaintenance();
    harness.downloadHttp.stopDownloadMaintenance();
    await harness.stop();
    console.log(JSON.stringify({ before, after: rows() }));
  `);
  assert.deepEqual(restarted, { before: ['ready', 'preparing'], after: ['ready'] });
  assert.deepEqual(folders(), [kept], 'a link that was already given out still works');
  assert.equal(fs.readdirSync(path.join(library, 'downloads', kept)).length, 2);
  assert.deepEqual(fs.readdirSync(path.join(library, 'music')), music, 'the music is untouched');
});
