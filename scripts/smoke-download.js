// Manual smoke test of the delivery side only: ZIP generation, the download repository and the
// HTTP server, against temporary storage. It involves neither Discord nor the search; the whole
// workflow is covered by test/downloadWorkflow.test.js and test/downloadPlaylist.test.js.
// Run it with `node scripts/smoke-download.js`.
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.BOT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-smoke-'));
process.env.MUSIC_INDEX_PATH = path.join(process.env.BOT_DATA_DIR, 'index.json');
process.env.DOWNLOAD_DIR = path.join(process.env.BOT_DATA_DIR, 'downloads');
process.env.DOWNLOAD_PUBLIC_BASE_URL = 'https://music.example.com';
require('../src/core/downloadConfig').config.httpPort = 0; // Any free port.

const { getDatabase } = require('../src/database/store');
const { createArchive } = require('../src/services/zipArchiveService');
const nodeHttp = require('http');
const http = require('../src/services/downloadHttpService');

async function main() {
  // getDatabase() opens/creates the library database for the configured index path.
  const db = getDatabase();
  console.log('schema version:', require('../src/database/database').schemaVersion(db));

  // A fake "library" audio file.
  const audioPath = path.join(process.env.BOT_DATA_DIR, 'audio.opus');
  fs.writeFileSync(
    audioPath,
    Buffer.concat([Buffer.alloc(3000, 7), Buffer.from('hello unicode 🎵')])
  );

  const outPath = path.join(process.env.BOT_DATA_DIR, 'archive.zip');
  const result = await createArchive({
    outPath,
    entries: [{ name: 'Şarkı Adı (Official Audio).opus', filePath: audioPath }]
  });
  console.log('zip:', result.archiveSize, 'bytes,', result.entryCount, 'entries');

  // Validate the zip structure manually.
  const buf = fs.readFileSync(outPath);
  console.log('local header sig ok:', buf.readUInt32LE(0) === 0x04034b50);
  console.log('end sig ok:', buf.readUInt32LE(buf.length - 22) === 0x06054b50);

  // Repository flow.
  const { DownloadRepository } = require('../src/database/downloadRepository');
  const repo = new DownloadRepository();
  const token = require('crypto').randomBytes(32).toString('base64url');
  const requestId = repo.create({
    traceId: 't1',
    userId: 'u1',
    username: 'tester',
    token,
    maxRequests: 5
  });
  console.log('created request:', requestId);
  repo.linkTracks(requestId, [null]);
  const expires = new Date(Date.now() + 600000);
  repo.markReady(requestId, {
    archivePath: `music-download-${requestId}.zip`,
    archiveFilename: `${requestId}.zip`,
    archiveSize: result.archiveSize,
    readyAt: new Date(),
    expiresAt: expires
  });

  fs.mkdirSync(process.env.DOWNLOAD_DIR, { recursive: true });
  fs.copyFileSync(outPath, path.join(process.env.DOWNLOAD_DIR, `music-download-${requestId}.zip`));

  // HTTP server.
  const server = await http.startDownloadHttpServer();
  const port = server.address().port;
  console.log('server port:', port);

  const base = `http://127.0.0.1:${port}/download/`;
  const get = (tok, options = {}) =>
    new Promise((resolve, reject) => {
      const req = nodeHttp.request(base + tok, options, (res) => {
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
        });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, size }));
      });
      req.on('error', reject);
      req.end();
    });

  console.log('HEAD:', (await get(token, { method: 'HEAD' })).status);
  console.log('GET 1:', (await get(token)).status);
  console.log('GET 2:', (await get(token)).status);
  // Exhaust the limit.
  await get(token);
  await get(token);
  await get(token);
  console.log('GET 6 (expect 429):', (await get(token)).status);
  console.log('bad token (expect 404):', (await get('x'.repeat(43))).status);

  // Expiry.
  db.prepare('UPDATE download_requests SET expires_at = ? WHERE id = ?').run(
    new Date(Date.now() - 1000).toISOString(),
    requestId
  );
  console.log('GET expired (expect 410):', (await get(token)).status);

  await http.stopDownloadHttpServer();
  console.log('SMOKE OK');
}

main().catch((error) => {
  console.error('SMOKE FAILED:', error);
  process.exit(1);
});
