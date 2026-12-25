const { transaction } = require('./database');
const { normalizeTrack } = require('../core/trackModel');

// Track property -> column. Optional properties are left off a track when NULL.
const COLUMNS = {
  id: 'video_id',
  title: 'title',
  artist: 'artist',
  album: 'album',
  year: 'year',
  videoTitle: 'video_title',
  titleSan: 'title_san',
  filePath: 'file_path',
  url: 'url',
  duration: 'duration',
  artworkUrl: 'artwork_url',
  musicId: 'music_id',
  lyrics: 'lyrics_path'
};
const OPTIONAL_COLUMNS = {
  displayTitle: 'display_title',
  thumbnail: 'thumbnail',
  metadataSource: 'metadata_source',
  lyricsOffset: 'lyrics_offset'
};
const ALL_COLUMNS = { ...COLUMNS, ...OPTIONAL_COLUMNS };
const NAMES = [...Object.values(ALL_COLUMNS), 'extra'];

function toRow(track) {
  const row = {};
  for (const [property, column] of Object.entries(ALL_COLUMNS))
    row[column] = track[property] ?? null;
  // Fields this version does not know about survive a round trip.
  const extra = Object.fromEntries(
    Object.entries(track).filter(
      ([property, value]) =>
        !(property in ALL_COLUMNS) && property !== 'artists' && value !== undefined
    )
  );
  row.extra = Object.keys(extra).length ? JSON.stringify(extra) : null;
  return row;
}

// One record with unreadable optional fields must not make the whole library unavailable.
function parseExtra(row) {
  if (!row.extra) return {};
  try {
    const extra = JSON.parse(row.extra);
    if (extra && typeof extra === 'object' && !Array.isArray(extra)) return extra;
  } catch {
    // Reported below together with other unusable values.
  }
  console.warn('[Library] Ignoring malformed extra metadata:', { track: row.video_id || row.id });
  return {};
}

function toTrack(row, artists) {
  const track = parseExtra(row);
  for (const [property, column] of Object.entries(COLUMNS)) track[property] = row[column];
  for (const [property, column] of Object.entries(OPTIONAL_COLUMNS))
    if (row[column] !== null) track[property] = row[column];
  if (artists.length)
    track.artists = artists.map((artist) => ({ id: artist.artist_id, name: artist.name }));
  return track;
}

class TrackRepository {
  constructor(db) {
    this.db = db;
    const prepare = (sql) => db.prepare(sql);
    this.statements = {
      all: prepare('SELECT * FROM tracks ORDER BY id'),
      allArtists: prepare('SELECT * FROM track_artists ORDER BY track_id, position'),
      artists: prepare('SELECT * FROM track_artists WHERE track_id = ? ORDER BY position'),
      byKey: prepare('SELECT * FROM tracks WHERE id = ?'),
      byVideoId: prepare('SELECT * FROM tracks WHERE video_id = ?'),
      byFilePath: prepare('SELECT * FROM tracks WHERE file_path = ? ORDER BY id LIMIT 1'),
      byTitle: prepare('SELECT * FROM tracks WHERE title_san = ? ORDER BY id LIMIT 1'),
      unidentifiedByTitle: prepare(
        'SELECT * FROM tracks WHERE title_san = ? AND video_id IS NULL ORDER BY id LIMIT 1'
      ),
      count: prepare('SELECT count(*) AS count FROM tracks'),
      insert: prepare(
        `INSERT INTO tracks(${NAMES.join(', ')}) VALUES(${NAMES.map((name) => `:${name}`).join(', ')})`
      ),
      update: prepare(
        `UPDATE tracks SET ${NAMES.map((name) => `${name} = :${name}`).join(', ')} WHERE id = :key`
      ),
      deleteArtists: prepare('DELETE FROM track_artists WHERE track_id = ?'),
      insertArtist: prepare(
        'INSERT INTO track_artists(track_id, position, artist_id, name) VALUES(?, ?, ?, ?)'
      ),
      lyrics: prepare('UPDATE tracks SET lyrics_path = ? WHERE video_id = ? RETURNING id'),
      offsetByVideoId: prepare(
        'UPDATE tracks SET lyrics_offset = ? WHERE video_id = ? RETURNING id'
      ),
      offsetByTitle: prepare(
        `UPDATE tracks SET lyrics_offset = ?
         WHERE id = (SELECT id FROM tracks WHERE title_san = ? ORDER BY id LIMIT 1)
         RETURNING id`
      )
    };
  }

  hydrate(row) {
    return row ? toTrack(row, this.statements.artists.all(row.id)) : null;
  }

  entries() {
    const artists = Map.groupBy(this.statements.allArtists.all(), (artist) => artist.track_id);
    return this.statements.all
      .all()
      .map((row) => ({ key: row.id, track: toTrack(row, artists.get(row.id) || []) }));
  }

  list() {
    return this.entries().map((entry) => entry.track);
  }

  findByKey(key) {
    return this.hydrate(this.statements.byKey.get(key));
  }

  count() {
    return this.statements.count.get().count;
  }

  findByVideoId(id) {
    return this.hydrate(this.statements.byVideoId.get(id));
  }

  findByTitle(titleSan) {
    return this.hydrate(this.statements.byTitle.get(titleSan));
  }

  // The same recording is identified by video ID, then file, then (without an ID) title.
  findRow({ id, filePath, titleSan }) {
    return (
      (id && this.statements.byVideoId.get(id)) ||
      (filePath && this.statements.byFilePath.get(filePath)) ||
      (!id && titleSan && this.statements.unidentifiedByTitle.get(titleSan)) ||
      null
    );
  }

  // Stricter than findRow: legacy records with different IDs or files stay separate.
  findDuplicateKey({ id, filePath, titleSan }) {
    const { byVideoId, byFilePath, unidentifiedByTitle } = this.statements;
    const row = id
      ? byVideoId.get(id)
      : filePath
        ? byFilePath.get(filePath)
        : unidentifiedByTitle.get(titleSan);
    return row?.id ?? null;
  }

  has(track) {
    return Boolean(this.findRow(track));
  }

  write(track, key = null) {
    const row = toRow(track);
    if (key === null) key = this.statements.insert.run(row).lastInsertRowid;
    else {
      this.statements.update.run({ ...row, key });
      this.statements.deleteArtists.run(key);
    }
    (track.artists || []).forEach((artist, position) =>
      this.statements.insertArtist.run(key, position, artist.id ?? null, artist.name)
    );
    return key;
  }

  insertMany(tracks) {
    transaction(this.db, () => tracks.forEach((track) => this.write(normalizeTrack(track))));
  }

  // Merges into the existing record, keeping fields the caller does not mention.
  // Like the setters below, returns the internal key of the written record.
  save(track) {
    return transaction(this.db, () => {
      const existing = this.findRow(track);
      const merged = normalizeTrack(existing ? { ...this.hydrate(existing), ...track } : track);
      return this.write(merged, existing?.id);
    });
  }

  // Applies a change to the current record, not to a copy the caller read earlier.
  update(key, change) {
    transaction(this.db, () => {
      const current = this.findByKey(key);
      if (current) this.write(normalizeTrack(change(current)), key);
    });
  }

  setLyrics(videoId, reference) {
    return this.statements.lyrics.get(reference, videoId)?.id ?? null;
  }

  setLyricsOffset({ id, titleSan }, offset) {
    const row = id
      ? this.statements.offsetByVideoId.get(offset, id)
      : this.statements.offsetByTitle.get(offset, titleSan ?? null);
    return row?.id ?? null;
  }
}

module.exports = { TrackRepository };
