// Persistence for the music download feature. All state lives in the bot's existing SQLite
// database; nothing here opens a second connection. The raw download token never reaches the
// database — only its SHA-256 hash — so a leaked database cannot hand out archives.
const { createHash } = require('crypto');
const { getDatabase } = require('./store');
const { transaction } = require('./database');

function tokenHash(token) {
  return createHash('sha256').update(token).digest('hex');
}

class DownloadRepository {
  constructor(db = getDatabase()) {
    this.db = db;
    const prepare = (sql) => db.prepare(sql);
    this.statements = {
      insert: prepare(
        `INSERT INTO download_requests(
           trace_id, user_id, username, token_hash, status, created_at, max_requests)
         VALUES(:traceId, :userId, :username, :tokenHash, 'preparing', :createdAt, :maxRequests)`
      ),
      linkTracks: prepare(
        'INSERT INTO download_request_tracks(request_id, position, track_id) VALUES(?, ?, ?)'
      ),
      markReady: prepare(
        `UPDATE download_requests
            SET status = 'ready', archive_path = :archivePath, archive_filename = :archiveFilename,
                archive_size = :archiveSize, ready_at = :readyAt, expires_at = :expiresAt
          WHERE id = :id AND status = 'preparing'`
      ),
      markFailed: prepare(
        `UPDATE download_requests SET status = 'failed'
          WHERE id = ? AND status IN ('preparing', 'ready')`
      ),
      end: prepare(
        `UPDATE download_requests
            SET archive_path = NULL, archive_filename = NULL, archive_size = NULL,
                status = 'expired'
          WHERE id = ?`
      ),
      findByTokenHash: prepare('SELECT * FROM download_requests WHERE token_hash = ?'),
      findById: prepare('SELECT * FROM download_requests WHERE id = ?'),
      // The request limit is enforced atomically: the counter only moves when the row still
      // satisfies every condition, so concurrent requests cannot both pass the last slot.
      consume: prepare(
        `UPDATE download_requests
            SET accepted_requests = accepted_requests + 1
          WHERE token_hash = :tokenHash AND status = 'ready' AND expires_at > :now
            AND accepted_requests < max_requests`
      ),
      cleanupCandidates: prepare(
        `SELECT * FROM download_requests
          WHERE (status = 'ready' AND (expires_at <= :now OR accepted_requests >= max_requests))
             OR status = 'failed'
             OR (status = 'expired' AND expires_at <= :endedBefore)
             OR (status = 'preparing' AND created_at <= :staleBefore)`
      ),
      delete: prepare('DELETE FROM download_requests WHERE id = ?'),
      tracksFor: prepare(
        'SELECT track_id FROM download_request_tracks WHERE request_id = ? ORDER BY position'
      ),
      allArchivePaths: prepare(
        'SELECT archive_path FROM download_requests WHERE archive_path IS NOT NULL'
      )
    };
  }

  // A request starts in 'preparing'; the expiry timer only starts when markReady() runs.
  create({ traceId, userId, username, token, maxRequests, now = new Date() }) {
    return transaction(this.db, () => {
      const { lastInsertRowid } = this.statements.insert.run({
        traceId,
        userId,
        username,
        tokenHash: tokenHash(token),
        createdAt: now.toISOString(),
        maxRequests
      });
      return Number(lastInsertRowid);
    });
  }

  linkTracks(requestId, trackIds) {
    transaction(this.db, () =>
      trackIds.forEach((trackId, position) =>
        this.statements.linkTracks.run(requestId, position, trackId)
      )
    );
  }

  // Returns false when the request already ended (a failure raced with readiness).
  markReady(requestId, { archivePath, archiveFilename, archiveSize, readyAt, expiresAt }) {
    return transaction(this.db, () => {
      const { changes } = this.statements.markReady.run({
        id: requestId,
        archivePath,
        archiveFilename,
        archiveSize,
        readyAt: readyAt.toISOString(),
        expiresAt: expiresAt.toISOString()
      });
      return changes > 0;
    });
  }

  // Also ends a request whose link was ready but never reached the user.
  markFailed(requestId) {
    return transaction(this.db, () => this.statements.markFailed.run(requestId).changes > 0);
  }

  // The archive is gone; the row stays for a while so that the link can say why.
  end(requestId) {
    transaction(this.db, () => this.statements.end.run(requestId));
  }

  findByTokenHash(hash) {
    const row = this.statements.findByTokenHash.get(hash);
    return row ? this.withTracks(row) : null;
  }

  findById(requestId) {
    const row = this.statements.findById.get(requestId);
    return row ? this.withTracks(row) : null;
  }

  withTracks(row) {
    return {
      ...row,
      trackIds: this.statements.tracksFor.all(row.id).map(({ track_id }) => track_id)
    };
  }

  // Atomically accepts one HTTP download for the token. Returns one of:
  //   { outcome: 'accepted', request }
  //   { outcome: 'not-found' } | { outcome: 'expired', request } | { outcome: 'exhausted', request }
  consumeRequest(token, now = new Date()) {
    const hash = tokenHash(token);
    return transaction(this.db, () => {
      const { changes } = this.statements.consume.run({
        tokenHash: hash,
        now: now.toISOString()
      });
      const request = this.findByTokenHash(hash);
      if (!request) return { outcome: 'not-found' };
      if (request.status !== 'ready') return { outcome: 'expired', request };
      if (new Date(request.expires_at) <= now) return { outcome: 'expired', request };
      if (changes > 0) return { outcome: 'accepted', request };
      return { outcome: 'exhausted', request };
    });
  }

  // Rows whose archive may be removed once no transfer is active: expired or exhausted 'ready'
  // rows, failed rows, 'preparing' rows older than the stale threshold (crash leftovers), and ended
  // links that expired before endedBefore.
  cleanupCandidates({
    now = new Date(),
    staleBefore = new Date(Date.now() - 30 * 60_000),
    endedBefore = new Date(0)
  } = {}) {
    return this.statements.cleanupCandidates
      .all({
        now: now.toISOString(),
        staleBefore: staleBefore.toISOString(),
        endedBefore: endedBefore.toISOString()
      })
      .map((row) => this.withTracks(row));
  }

  remove(requestId) {
    transaction(this.db, () => this.statements.delete.run(requestId));
  }

  // Archive basenames every live row claims; cleanup never touches anything else.
  allArchivePaths() {
    return this.statements.allArchivePaths.all().map(({ archive_path }) => archive_path);
  }
}

module.exports = { DownloadRepository, tokenHash };
