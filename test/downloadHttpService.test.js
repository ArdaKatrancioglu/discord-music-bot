const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('node:http');

process.env.ANALYTICS_DISABLED = 'true';
const DOWNLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-http-'));
process.env.DOWNLOAD_DIR = DOWNLOAD_DIR;
process.env.DOWNLOAD_MAX_REQUESTS_PER_TOKEN = '3';

const { config } = require('../src/core/downloadConfig');
const { openDatabase } = require('../src/database/database');
const { DownloadRepository } = require('../src/database/downloadRepository');
const downloadHttp = require('../src/services/downloadHttpService');

const db = openDatabase(path.join(DOWNLOAD_DIR, 'test.sqlite'));
const repository = new DownloadRepository(db);
let server;
let baseUrl;

const ARCHIVE_BYTES = Buffer.from('ZIP-ARCHIVE-CONTENT-FOR-TESTING-1234567890');

function readyRequest({ token, maxRequests = 3, expiresAt = new Date(Date.now() + 600_000) }) {
  const requestId = repository.create({
    traceId: 't',
    userId: 'u',
    username: 'tester',
    token,
    maxRequests
  });
  const archiveName = `${requestId}.zip`;
  fs.writeFileSync(path.join(DOWNLOAD_DIR, archiveName), ARCHIVE_BYTES);
  repository.markReady(requestId, {
    archivePath: archiveName,
    archiveFilename: archiveName,
    archiveSize: ARCHIVE_BYTES.length,
    readyAt: new Date(),
    expiresAt
  });
  return requestId;
}

function request(tokenPath, { headers = {}, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}${tokenPath}`, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
      );
    });
    req.on('error', reject);
    req.end();
  });
}

test.before(async () => {
  config.httpPort = 0; // Ephemeral port for the test process.
  server = await downloadHttp.startDownloadHttpServer({ repository });
  baseUrl = `http://127.0.0.1:${server.address().port}/download/`;
});

test.after(async () => {
  await downloadHttp.stopDownloadHttpServer();
  db.close();
  fs.rmSync(DOWNLOAD_DIR, { recursive: true, force: true });
});

test('a valid token streams the archive with safe headers and counts as one request', async () => {
  const token = 'a'.repeat(43);
  readyRequest({ token });
  const response = await request(token, { headers: { 'User-Agent': 'curl/8' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers['content-type'], 'application/zip');
  assert.equal(Number(response.headers['content-length']), ARCHIVE_BYTES.length);
  assert.equal(response.headers['cache-control'], 'private, no-store');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.match(response.headers['content-disposition'], /^attachment;/);
  assert.deepEqual(response.body, ARCHIVE_BYTES);
});

test('HEAD and preview-bot fetches never consume the per-token limit', async () => {
  const token = 'b'.repeat(43);
  readyRequest({ token });
  const head = await request(token, { method: 'HEAD', headers: { 'User-Agent': 'curl/8' } });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0, 'HEAD carries no body');
  const preview = await request(token, { headers: { 'User-Agent': 'Discordbot/2.1' } });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.length, 0, 'preview bots do not receive the archive body');
  const row = repository.findByTokenHash(
    require('crypto').createHash('sha256').update(token).digest('hex')
  );
  assert.equal(row.accepted_requests, 0, 'neither HEAD nor preview counted');
});

test('the limit is global per token and answers 429 once exhausted', async () => {
  const token = 'c'.repeat(43);
  readyRequest({ token, maxRequests: 3 });
  assert.equal((await request(token)).status, 200);
  assert.equal((await request(token)).status, 200);
  assert.equal((await request(token)).status, 200);
  const limited = await request(token);
  assert.equal(limited.status, 429);
});

test('Range requests cannot bypass the limit: they receive the full body as 200', async () => {
  const token = 'd'.repeat(43);
  readyRequest({ token, maxRequests: 5 });
  const response = await request(token, { headers: { Range: 'bytes=0-99' } });
  assert.equal(response.status, 200, 'no 206 partial responses');
  assert.deepEqual(response.body, ARCHIVE_BYTES, 'the full archive is sent');
  const row = repository.findByTokenHash(
    require('crypto').createHash('sha256').update(token).digest('hex')
  );
  assert.equal(row.accepted_requests, 1, 'an interrupted/resumed transfer still counts once');
});

test('unknown, malformed and expired tokens map to 404 and 410', async () => {
  assert.equal((await request('x'.repeat(43))).status, 404);
  assert.equal((await request('not-a-token')).status, 404);
  const token = 'e'.repeat(43);
  readyRequest({ token, expiresAt: new Date(Date.now() - 1000) });
  assert.equal((await request(token)).status, 410);
});

test('stored archive paths are confined to the download directory', () => {
  assert.equal(downloadHttp.resolveArchivePath('1.zip'), path.join(DOWNLOAD_DIR, '1.zip'));
  assert.equal(downloadHttp.resolveArchivePath('../escape.zip'), null);
  assert.equal(downloadHttp.resolveArchivePath('..\\escape.zip'), null);
  assert.equal(downloadHttp.resolveArchivePath('/etc/passwd'), null);
  assert.equal(downloadHttp.resolveArchivePath('C:\\Windows\\win.ini'), null);
  assert.equal(downloadHttp.resolveArchivePath(''), null);
  assert.equal(downloadHttp.resolveArchivePath(null), null);
});

test('cleanup removes expired and failed archives but protects active transfers', async () => {
  const expiredToken = '0'.repeat(43);
  const expiredId = readyRequest({
    token: expiredToken,
    expiresAt: new Date(Date.now() - 1000)
  });
  const failedId = repository.create({
    traceId: 't',
    userId: 'u',
    username: 'tester',
    token: '1'.repeat(43),
    maxRequests: 3
  });
  repository.markFailed(failedId);

  const liveToken = '2'.repeat(43);
  const liveId = readyRequest({ token: liveToken });
  downloadHttp.beginTransfer(liveId);
  await downloadHttp.runCleanup({ repository });
  downloadHttp.endTransfer(liveId);

  assert.ok(!fs.existsSync(path.join(DOWNLOAD_DIR, `${expiredId}.zip`)), 'expired archive removed');
  assert.ok(!repository.findById(expiredId), 'expired row removed');
  assert.ok(!repository.findById(failedId), 'failed row removed');
  assert.ok(fs.existsSync(path.join(DOWNLOAD_DIR, `${liveId}.zip`)), 'live archive kept');
  assert.ok(repository.findById(liveId), 'live row kept');
});

test('orphan files from crashed runs are reclaimed once old enough', async () => {
  const orphan = path.join(DOWNLOAD_DIR, 'orphan.zip');
  fs.writeFileSync(orphan, 'leftover');
  const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
  fs.utimesSync(orphan, old, old);
  const fresh = path.join(DOWNLOAD_DIR, 'fresh-orphan.zip');
  fs.writeFileSync(fresh, 'recent');
  await downloadHttp.runCleanup({ repository });
  assert.ok(!fs.existsSync(orphan), 'old orphans removed');
  assert.ok(fs.existsSync(fresh), 'recent files are left alone');
  fs.rmSync(fresh, { force: true });
});

test('storage usage reports the archive bytes on disk', async () => {
  const usage = await downloadHttp.getStorageUsage();
  assert.equal(typeof usage, 'number');
  assert.ok(usage >= 0);
});
