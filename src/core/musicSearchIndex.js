const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { libraryDataFile, resolveIndexPath } = require('./libraryPaths');
const {
  normalizeText,
  tokenize,
  trackKey,
  trackFields,
  fuzzyScorers,
  scoreTrack,
  selectConfidentMatch,
  phraseWords,
  trigrams
} = require('./searchText');
const { NOOP_TRACE } = require('../services/perfService');

const CANDIDATE_LIMIT = 100;
const LYRICS_CANDIDATE_LIMIT = 20;
// Short phrases occur in many songs, and a wrong lyrics match would play the wrong song. Quoting
// words exactly needs fewer of them than remembering them approximately.
const EXACT_LYRICS_WORDS = 4;
const SIMILAR_LYRICS_WORDS = 6;
const SIMILAR_LYRICS_SCORE = 0.9;

class MusicSearchIndex {
  constructor({
    storePath = libraryDataFile(resolveIndexPath(), 'search.sqlite'),
    exclusive = false,
    lyrics = null
  } = {}) {
    this.storePath = storePath;
    // A LyricsRepository. Without one, only titles and artists are searched.
    this.lyrics = lyrics;
    if (storePath !== ':memory:') fs.mkdirSync(path.dirname(storePath), { recursive: true });
    this.db = new DatabaseSync(storePath);
    try {
      if (exclusive) this.db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; ROLLBACK;');
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS tracks (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, title TEXT NOT NULL, artist TEXT NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(title, artist, tokenize='unicode61', prefix='2 3 4');
      CREATE VIRTUAL TABLE IF NOT EXISTS trigrams USING fts5(title, artist, tokenize='trigram');
      CREATE TABLE IF NOT EXISTS lyric_documents (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, version TEXT NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS lyrics USING fts5(content, tokenize='trigram');`);
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.documents = new Map(
      this.db
        .prepare('SELECT * FROM tracks')
        .all()
        .map((row) => [row.key, row])
    );
    this.documentFrequency = new Map();
    this.refreshFrequency();
  }

  get size() {
    return this.documents.size;
  }

  refreshFrequency() {
    this.documentFrequency.clear();
    for (const row of this.documents.values()) {
      for (const token of new Set(tokenize(`${row.title} ${row.artist}`))) {
        this.documentFrequency.set(token, (this.documentFrequency.get(token) || 0) + 1);
      }
    }
  }

  replaceTrack(track) {
    const key = trackKey(track),
      fields = trackFields(track);
    const old = this.documents.get(key);
    if (old && old.title === fields.title && old.artist === fields.artist) return false;
    if (old) {
      this.db.prepare('DELETE FROM words WHERE rowid=?').run(old.id);
      this.db.prepare('DELETE FROM trigrams WHERE rowid=?').run(old.id);
      this.db
        .prepare('UPDATE tracks SET title=?, artist=? WHERE id=?')
        .run(fields.title, fields.artist, old.id);
    } else {
      this.db
        .prepare('INSERT INTO tracks(key,title,artist) VALUES(?,?,?)')
        .run(key, fields.title, fields.artist);
    }
    const row = this.db.prepare('SELECT * FROM tracks WHERE key=?').get(key);
    this.db
      .prepare('INSERT INTO words(rowid,title,artist) VALUES(?,?,?)')
      .run(row.id, fields.title, fields.artist);
    this.db
      .prepare('INSERT INTO trigrams(rowid,title,artist) VALUES(?,?,?)')
      .run(row.id, fields.title, fields.artist);
    this.documents.set(key, row);
    return true;
  }

  synchronize(tracks, { rebuild = false } = {}) {
    let generated = 0,
      removed = 0;
    this.db.exec('BEGIN');
    try {
      if (rebuild) {
        this.db.exec('DELETE FROM tracks; DELETE FROM words; DELETE FROM trigrams;');
        this.documents.clear();
      }
      const keys = new Set(tracks.map(trackKey));
      for (const [key, row] of this.documents) {
        if (keys.has(key)) continue;
        this.db.prepare('DELETE FROM words WHERE rowid=?').run(row.id);
        this.db.prepare('DELETE FROM trigrams WHERE rowid=?').run(row.id);
        this.db.prepare('DELETE FROM tracks WHERE id=?').run(row.id);
        this.documents.delete(key);
        removed++;
      }
      for (const track of tracks) if (this.replaceTrack(track)) generated++;
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.documents = new Map(
        this.db
          .prepare('SELECT * FROM tracks')
          .all()
          .map((row) => [row.key, row])
      );
      this.refreshFrequency();
      throw error;
    }
    if (generated || removed || rebuild) this.refreshFrequency();
    return { generated, removed, indexed: this.size };
  }

  // Brings the lyrics index in line with the library: new, changed and deleted documents.
  synchronizeLyrics({ rebuild = false } = {}) {
    if (!this.lyrics) return { generated: 0, removed: 0, indexed: 0 };
    const current = new Map();
    for (const item of this.lyrics.versions()) {
      const key = trackKey(item.track);
      if (!current.has(key)) current.set(key, item);
    }
    let generated = 0,
      removed = 0;
    this.db.exec('BEGIN');
    try {
      if (rebuild) this.db.exec('DELETE FROM lyric_documents; DELETE FROM lyrics;');
      const indexed = new Map(
        this.db
          .prepare('SELECT * FROM lyric_documents')
          .all()
          .map((row) => [row.key, row])
      );
      const removeText = this.db.prepare('DELETE FROM lyrics WHERE rowid=?');
      const removeDocument = this.db.prepare('DELETE FROM lyric_documents WHERE id=?');
      const addDocument = this.db.prepare('INSERT INTO lyric_documents(key,version) VALUES(?,?)');
      const addText = this.db.prepare('INSERT INTO lyrics(rowid,content) VALUES(?,?)');
      for (const [key, row] of indexed) {
        if (current.get(key)?.version === row.version) continue;
        removeText.run(row.id);
        removeDocument.run(row.id);
        if (!current.has(key)) removed++;
      }
      for (const [key, { trackKey: libraryKey, version }] of current) {
        if (indexed.get(key)?.version === version) continue;
        // Malformed lyrics are indexed as empty text, so they are not parsed again every time.
        const text = normalizeText(this.lyrics.read(libraryKey)?.plainLyrics);
        addText.run(addDocument.run(key, version).lastInsertRowid, text);
        generated++;
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { generated, removed, indexed: current.size };
  }

  // Finds the song a lyrics fragment comes from. Results have the same shape as in search().
  searchLyrics(phrase, queryTokens, byKey, partialRatio) {
    const wordCount = phraseWords(queryTokens);
    if (wordCount < EXACT_LYRICS_WORDS) return selectConfidentMatch([]);
    this.synchronizeLyrics();
    const find = this.db.prepare(
      `SELECT d.key, l.content FROM lyrics l JOIN lyric_documents d ON d.id = l.rowid
       WHERE lyrics MATCH ? ORDER BY bm25(lyrics), l.rowid LIMIT ?`
    );
    const found = new Map();
    const collect = (expression) => {
      for (const row of find.all(expression, LYRICS_CANDIDATE_LIMIT)) found.set(row.key, row.content);
    };
    collect(`"${phrase}"`);
    if (!found.size && wordCount >= SIMILAR_LYRICS_WORDS) {
      // Spaced words are matched whole; a phrase in a single token is matched by its parts.
      const parts = queryTokens.length === 1 ? trigrams(phrase) : queryTokens;
      const terms = parts.filter((part) => Array.from(part).length >= 3).slice(0, 128);
      if (terms.length) collect(terms.map((term) => `"${term}"`).join(' OR '));
    }
    const candidates = [...found]
      .map(([key, content]) => {
        const score = content.includes(phrase) ? 1 : partialRatio(phrase, content) / 100;
        return { key, track: byKey.get(key), score, quality: score, coverage: score };
      })
      .filter((candidate) => candidate.track)
      .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key, 'en'));
    return { ...selectConfidentMatch(candidates, { threshold: SIMILAR_LYRICS_SCORE }), candidates };
  }

  upsert(track) {
    this.db.exec('BEGIN');
    let changed;
    try {
      changed = this.replaceTrack(track);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.documents = new Map(
        this.db
          .prepare('SELECT * FROM tracks')
          .all()
          .map((row) => [row.key, row])
      );
      throw error;
    }
    if (changed) this.refreshFrequency();
    return { generated: Number(changed), indexed: this.size };
  }

  retrieve(queryTokens, ratio) {
    if (!queryTokens.length) return [];
    const expanded = new Set(queryTokens);
    // A transposition in a short word can share no trigrams at all (edis/edsi).
    // Expand those unknown query terms against the indexed vocabulary only.
    for (const token of queryTokens) {
      if (token.length < 3 || token.length > 4 || this.documentFrequency.has(token)) continue;
      const alternatives = [...this.documentFrequency.keys()]
        .map((word) => ({ word, similarity: ratio(token, word) / 100 }))
        .filter((item) => item.similarity >= 0.72)
        .sort((a, b) => b.similarity - a.similarity || a.word.localeCompare(b.word, 'en'))
        .slice(0, 3);
      for (const item of alternatives) expanded.add(item.word);
    }
    const words = [...expanded].map((token) => `"${token}"*`).join(' OR ');
    const grams = new Set();
    for (const token of queryTokens) {
      const chars = Array.from(token);
      for (let i = 0; i <= chars.length - 3 && grams.size < 128; i++)
        grams.add(chars.slice(i, i + 3).join(''));
    }
    const wordRows = this.db
      .prepare(
        'SELECT rowid, bm25(words) AS rank FROM words WHERE words MATCH ? ORDER BY rank, rowid LIMIT ?'
      )
      .all(words, CANDIDATE_LIMIT);
    const gramRows = grams.size
      ? this.db
        .prepare(
          'SELECT rowid, bm25(trigrams) AS rank FROM trigrams WHERE trigrams MATCH ? ORDER BY rank, rowid LIMIT ?'
        )
        .all([...grams].map((gram) => `"${gram}"`).join(' OR '), CANDIDATE_LIMIT)
      : [];
    // The FTS5 trigram tokenizer cannot index one- or two-character substrings.
    const shortTokens = queryTokens.filter((token) => Array.from(token).length < 3);
    const shortRows = shortTokens.length
      ? this.db
        .prepare(
          `SELECT id AS rowid FROM tracks WHERE ${shortTokens.map(() => '(title LIKE ? OR artist LIKE ?)').join(' OR ')} ORDER BY id LIMIT ?`
        )
        .all(...shortTokens.flatMap((token) => [`%${token}%`, `%${token}%`]), CANDIDATE_LIMIT)
      : [];
    const fused = new Map();
    for (const [rows, weight] of [
      [wordRows, 0.65],
      [gramRows, 0.35],
      [shortRows, 0.1]
    ])
      rows.forEach((row, rank) => {
        const item = fused.get(row.rowid) || { rowid: row.rowid, retrievalScore: 0 };
        item.retrievalScore += weight / (60 + rank + 1);
        fused.set(row.rowid, item);
      });
    return [...fused.values()]
      .sort((a, b) => b.retrievalScore - a.retrievalScore || a.rowid - b.rowid)
      .slice(0, CANDIDATE_LIMIT);
  }

  async search(
    query,
    tracks,
    { limit = 5, threshold = 0.8, minimumMargin = 0.045, trace = NOOP_TRACE } = {}
  ) {
    const phrase = normalizeText(String(query || '').slice(0, 512));
    const queryTokens = [...new Set(tokenize(phrase))];
    if (!queryTokens.length || queryTokens.length > 32)
      return {
        match: null,
        bestScore: null,
        candidates: [],
        confident: false,
        reason: queryTokens.length ? 'query too long' : 'empty query',
        margin: 0
      };
    const { tokenRatio: ratio, partialRatio } = await fuzzyScorers();
    trace.measure('index_sync', () => this.synchronize(tracks), (result) => result, {
      phase: 'before-search'
    });
    const byKey = new Map(tracks.map((track) => [trackKey(track), track]));
    const byId = new Map([...this.documents.values()].map((row) => [row.id, row]));
    const hits = trace.measure(
      'lexical_retrieve',
      () => this.retrieve(queryTokens, ratio),
      (found) => ({ candidates: found.length })
    );
    const endRank = trace.start('lexical_rank');
    const candidates = hits
      .map((hit) => {
        const row = byId.get(hit.rowid);
        return {
          key: row.key,
          track: byKey.get(row.key),
          retrievalScore: hit.retrievalScore,
          ...scoreTrack(queryTokens, row, this.documentFrequency, this.size, ratio, phrase)
        };
      })
      .filter((candidate) => candidate.track)
      .sort(
        (a, b) =>
          b.score - a.score ||
          b.retrievalScore - a.retrievalScore ||
          a.key.localeCompare(b.key, 'en')
      );
    const confidence = selectConfidentMatch(candidates, { threshold, minimumMargin });
    endRank();
    // Titles and artists always decide first, and an ambiguous title stays ambiguous.
    if (this.lyrics && !confidence.match && confidence.reason !== 'ambiguous candidates') {
      try {
        const result = trace.measure(
          'lyrics_search',
          () => this.searchLyrics(phrase, queryTokens, byKey, partialRatio),
          (found) => ({ matched: Boolean(found.match) })
        );
        if (result.match)
          return {
            ...result,
            matchedBy: 'lyrics',
            candidates: result.candidates.slice(0, Math.max(0, limit)),
            candidateCount: result.candidates.length
          };
      } catch (error) {
        console.warn('[Lyrics Search] Skipped:', error.message);
      }
    }
    return {
      ...confidence,
      candidates: candidates.slice(0, Math.max(0, limit)),
      candidateCount: candidates.length
    };
  }

  close() {
    this.db.close();
  }
}

module.exports = { MusicSearchIndex, CANDIDATE_LIMIT, normalizeText };
