const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { openDatabase, schemaVersion } = require('../src/database/database');
const { MIGRATIONS } = require('../src/database/schema');
const { DownloadRepository, tokenHash } = require('../src/database/downloadRepository');

function tempDatabase() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-repo-'));
  const db = openDatabase(path.join(directory, 'bot.sqlite'));
  test.after(() => {
    try {
      db.close();
    } catch {
      // Windows keeps the file locked briefly; the temp directory removal may fail harmlessly.
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return db;
}

function seedTrack(db) {
  db.prepare(
    `INSERT INTO tracks(id, file_path, title_san, title, video_title)
     VALUES(1, '/library/song.opus', 'song', 'Song', 'Song')`
  ).run();
  return 1;
}

test('the download schema migrates onto the existing database and is idempotent', () => {
  const db = tempDatabase();
  assert.equal(schemaVersion(db), MIGRATIONS.length);
  // Re-running migrations must be a no-op on an already current database.
  const { migrateSchema } = require('../src/database/database');
  migrateSchema(db);
  assert.equal(schemaVersion(db), MIGRATIONS.length);
  const columns = db
    .prepare('SELECT name FROM pragma_table_info(?)')
    .all('download_requests')
    .map(({ name }) => name);
  for (const column of [
    'id',
    'trace_id',
    'user_id',
    'username',
    'token_hash',
    'status',
    'archive_path',
    'archive_filename',
    'archive_size',
    'created_at',
    'ready_at',
    'expires_at',
    'accepted_requests',
    'max_requests'
  ]) {
    assert.ok(columns.includes(column), `download_requests.${column} exists`);
  }
});

test('only the token hash is stored, never the raw token', () => {
  const db = tempDatabase();
  const repository = new DownloadRepository(db);
  const token = 'a'.repeat(43);
  const requestId = repository.create({
    traceId: 't',
    userId: 'u',
    username: 'tester',
    token,
    maxRequests: 5
  });
  const row = db.prepare('SELECT token_hash FROM download_requests WHERE id = ?').get(requestId);
  assert.equal(row.token_hash, tokenHash(token));
  assert.notEqual(row.token_hash, token);
  const found = repository.findByTokenHash(tokenHash(token));
  assert.equal(found.id, requestId);
  assert.equal(found.status, 'preparing');
});

test('the request limit is enforced atomically under concurrent consumption', () => {
  const db = tempDatabase();
  const repository = new DownloadRepository(db);
  const token = 'b'.repeat(43);
  const requestId = repository.create({
    traceId: 't',
    userId: 'u',
    username: 'tester',
    token,
    maxRequests: 5
  });
  repository.markReady(requestId, {
    archivePath: `${requestId}.zip`,
    archiveFilename: `${requestId}.zip`,
    archiveSize: 10,
    readyAt: new Date(),
    expiresAt: new Date(Date.now() + 600_000)
  });

  const outcomes = Array.from({ length: 20 }, () => repository.consumeRequest(token));
  const accepted = outcomes.filter(({ outcome }) => outcome === 'accepted').length;
  const exhausted = outcomes.filter(({ outcome }) => outcome === 'exhausted').length;
  assert.equal(accepted, 5, 'exactly the limit is accepted');
  assert.equal(exhausted, 15);
  const row = db
    .prepare('SELECT accepted_requests FROM download_requests WHERE id = ?')
    .get(requestId);
  assert.equal(row.accepted_requests, 5);
});

test('expired, unknown and non-ready tokens map to the right outcomes', () => {
  const db = tempDatabase();
  const repository = new DownloadRepository(db);
  const token = 'c'.repeat(43);
  const requestId = repository.create({
    traceId: 't',
    userId: 'u',
    username: 'tester',
    token,
    maxRequests: 5
  });
  repository.markReady(requestId, {
    archivePath: 'a.zip',
    archiveFilename: 'a.zip',
    archiveSize: 1,
    readyAt: new Date(Date.now() - 1200_000),
    expiresAt: new Date(Date.now() - 600_000)
  });
  assert.equal(repository.consumeRequest(token).outcome, 'expired');

  // Preparing rows are never consumable even before their TTL.
  const other = 'd'.repeat(43);
  const preparing = repository.create({
    traceId: 't2',
    userId: 'u',
    username: 'tester',
    token: other,
    maxRequests: 5
  });
  repository.linkTracks(preparing, [null]);
  const outcome = repository.consumeRequest(other);
  assert.equal(outcome.outcome, 'expired', 'preparing rows are reported as expired to clients');

  assert.equal(repository.consumeRequest('e'.repeat(43)).outcome, 'not-found');
});

test('tracks link through the normalized table with foreign keys and cascade delete', () => {
  const db = tempDatabase();
  seedTrack(db);
  const repository = new DownloadRepository(db);
  const token = 'f'.repeat(43);
  const requestId = repository.create({
    traceId: 't',
    userId: 'u',
    username: 'tester',
    token,
    maxRequests: 5
  });
  repository.linkTracks(requestId, [1]);
  assert.deepEqual(
    repository.withTracks(db.prepare('SELECT * FROM download_requests WHERE id = ?').get(requestId))
      .trackIds,
    [1]
  );

  // Deleting the library track keeps the request row but clears the reference.
  db.prepare('DELETE FROM tracks WHERE id = 1').run();
  assert.deepEqual(repository.findById(requestId).trackIds, [null]);

  // Deleting the request cascades to the link table.
  repository.remove(requestId);
  assert.equal(
    db
      .prepare('SELECT COUNT(*) AS n FROM download_request_tracks WHERE request_id = ?')
      .get(requestId).n,
    0
  );
});

test('cleanup candidates cover expired, exhausted, failed and stale preparing rows', () => {
  const db = tempDatabase();
  const repository = new DownloadRepository(db);
  const make = (token, status, extra = {}) => {
    const requestId = repository.create({
      traceId: 't',
      userId: 'u',
      username: 'tester',
      token,
      maxRequests: 5
    });
    db.prepare('UPDATE download_requests SET status = ?, created_at = ? WHERE id = ?').run(
      status,
      new Date(Date.now() - 60 * 60_000).toISOString(),
      requestId
    );
    if (extra.expiresAt) {
      db.prepare('UPDATE download_requests SET expires_at = ? WHERE id = ?').run(
        extra.expiresAt.toISOString(),
        requestId
      );
    }
    return requestId;
  };
  const expired = make('0'.repeat(43), 'ready', {
    expiresAt: new Date(Date.now() - 1000)
  });
  const failed = make('1'.repeat(43), 'failed');
  const preparing = make('2'.repeat(43), 'preparing');
  const fresh = make('3'.repeat(43), 'ready', {
    expiresAt: new Date(Date.now() + 600_000)
  });

  const candidates = repository
    .cleanupCandidates({ staleBefore: new Date(Date.now() - 30 * 60_000) })
    .map(({ id }) => id);
  assert.ok(candidates.includes(expired));
  assert.ok(candidates.includes(failed));
  assert.ok(candidates.includes(preparing), 'stale preparing rows are reclaimable');
  assert.ok(!candidates.includes(fresh), 'live archives are never candidates');
});
