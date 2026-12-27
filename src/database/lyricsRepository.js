const { createTtml, parseTtml } = require('../core/ttml');

function lyricsStatus(parsed) {
  return parsed.lines.length ? 'synced' : 'plain';
}

// One complete TTML document per track, addressed by the internal key tracks.id.
class LyricsRepository {
  constructor(db) {
    this.select = db.prepare('SELECT * FROM track_lyrics WHERE track_id = ?');
    this.upsert = db.prepare(
      `INSERT INTO track_lyrics(track_id, ttml, source, source_id, status, updated_at)
       VALUES(:trackKey, :ttml, :source, :sourceId, :status, :updatedAt)
       ON CONFLICT(track_id) DO UPDATE SET ttml = excluded.ttml, source = excluded.source,
         source_id = excluded.source_id, status = excluded.status,
         updated_at = excluded.updated_at`
    );
    this.delete = db.prepare('DELETE FROM track_lyrics WHERE track_id = ?');
    this.list = db.prepare(
      `SELECT l.track_id, l.updated_at, t.video_id, t.file_path, t.title_san, t.title
       FROM track_lyrics l JOIN tracks t ON t.id = l.track_id ORDER BY l.track_id`
    );
  }

  get(trackKey) {
    return this.select.get(trackKey) || null;
  }

  // Parsed lyrics, or null when there are none or the stored document is unusable.
  read(trackKey) {
    const row = this.get(trackKey);
    if (!row) return null;
    try {
      return parseTtml(row.ttml);
    } catch (error) {
      console.warn('[Lyrics] Ignoring malformed stored lyrics:', {
        trackKey,
        errorMessage: error.message
      });
      return null;
    }
  }

  // Stores a TTML document exactly as given. Throws when the parser cannot read it.
  saveDocument(trackKey, ttml, { source = null, sourceId = null } = {}) {
    this.upsert.run({
      trackKey,
      ttml,
      source,
      sourceId,
      status: lyricsStatus(parseTtml(ttml)),
      updatedAt: new Date().toISOString()
    });
  }

  // Stores fetched lyrics as TTML, which may already be prepared. Returns false without any text.
  save(trackKey, lyrics, track) {
    const ttml =
      lyrics.ttml ?? createTtml(lyrics, track.duration, { language: track.language || track.lang });
    if (!ttml) return false;
    this.saveDocument(trackKey, ttml, {
      source: typeof lyrics.source === 'string' ? lyrics.source : null,
      sourceId: (lyrics.sourceId ?? null) === null ? null : String(lyrics.sourceId)
    });
    return true;
  }

  remove(trackKey) {
    this.delete.run(trackKey);
  }

  // What the search index needs to find changed documents without reading all of them.
  versions() {
    return this.list.all().map((row) => ({
      trackKey: row.track_id,
      version: row.updated_at,
      track: {
        id: row.video_id,
        filePath: row.file_path,
        titleSan: row.title_san,
        title: row.title
      }
    }));
  }
}

module.exports = { LyricsRepository };
