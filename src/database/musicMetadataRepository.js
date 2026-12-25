// Cached YouTube Music lookups: { at: epoch milliseconds, metadata: object | null }.
class MusicMetadataRepository {
  constructor(db) {
    this.select = db.prepare(
      'SELECT fetched_at, metadata FROM music_metadata_cache WHERE video_id = ?'
    );
    this.upsert = db.prepare(
      `INSERT INTO music_metadata_cache(video_id, fetched_at, metadata) VALUES(?, ?, ?)
       ON CONFLICT(video_id) DO UPDATE SET fetched_at = excluded.fetched_at, metadata = excluded.metadata`
    );
  }

  get(videoId) {
    const row = this.select.get(videoId);
    return row && { at: row.fetched_at, metadata: row.metadata ? JSON.parse(row.metadata) : null };
  }

  set(videoId, { at, metadata }) {
    this.upsert.run(videoId, at, metadata ? JSON.stringify(metadata) : null);
  }
}

module.exports = { MusicMetadataRepository };
