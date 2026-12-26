// One-time transfer of the TTML files in lyrics/ into track_lyrics. The files are only ever read.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { databasePath } = require('../core/libraryPaths');
const { isLyricsReference, listLyricsFiles } = require('../core/legacyLyricsFiles');
const { lockOfflineLibrary } = require('../core/offlineGuard');
const { parseTtml } = require('../core/ttml');
const { openDatabase, transaction } = require('./database');
const { pendingLegacySources } = require('./legacyImport');
const { LyricsRepository } = require('./lyricsRepository');

const IMPORT_NAME = 'lyrics';

// True while lyrics files exist that the database has never been offered.
function hasPendingLyrics(indexPath, db) {
  if (db.prepare('SELECT 1 FROM legacy_imports WHERE source = ?').get(IMPORT_NAME)) return false;
  return listLyricsFiles(indexPath).length > 0;
}

// Fails on bytes that are not valid UTF-8 and keeps a byte order mark, so nothing is altered.
function decodeExactly(bytes) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

function readDocument(entry) {
  try {
    if (!entry.regular) throw new Error('not a regular file');
    const ttml = decodeExactly(fs.readFileSync(entry.file));
    parseTtml(ttml);
    return { ...entry, ttml };
  } catch (error) {
    return { ...entry, error: error.message };
  }
}

function transferLyrics(db, indexPath, report) {
  const repository = new LyricsRepository(db);
  const files = new Map(listLyricsFiles(indexPath).map((file) => [file.reference, file]));
  // Every file ends in exactly one of the first six counts.
  const counts = {
    files: files.size,
    imported: 0,
    existing: 0,
    conflicting: 0,
    malformed: 0,
    superseded: 0,
    orphaned: 0,
    missingFiles: 0,
    sharedFiles: 0,
    importedTracks: 0
  };
  const outcomes = new Map();
  // A file used by several tracks counts once, by its most useful outcome.
  const rank = ['imported', 'existing', 'conflicting', 'superseded', 'malformed', 'orphaned'];
  const settle = (reference, outcome) => {
    const previous = outcomes.get(reference);
    if (!previous || rank.indexOf(outcome) < rank.indexOf(previous))
      outcomes.set(reference, outcome);
  };
  const documents = new Map();
  const load = (reference) => {
    if (!documents.has(reference)) {
      const document = readDocument(files.get(reference));
      documents.set(reference, document);
      if (document.error) report(`${reference}: malformed, not imported (${document.error})`);
    }
    return documents.get(reference);
  };

  const users = new Map();
  const written = [];
  const rows = db.prepare('SELECT id, video_id, title, lyrics_path FROM tracks ORDER BY id').all();
  for (const track of rows) {
    const label = `track ${track.id} (${track.video_id || track.title})`;
    const recorded = track.lyrics_path;
    if (recorded && !isLyricsReference(recorded))
      report(`${label}: ignored invalid lyrics path ${recorded}`);
    else if (recorded && !files.has(recorded)) {
      report(`${label}: ${recorded} is missing`);
      counts.missingFiles++;
    }
    // The bot always named files after the video ID, so that identifies a file whose path was
    // not recorded. The recorded path still takes precedence.
    const named = track.video_id && `lyrics/${track.video_id}.ttml`;
    const candidates = [...new Set([recorded, named])].filter((reference) => files.has(reference));
    let chosen = null;
    for (const reference of candidates) {
      const document = load(reference);
      if (document.error) settle(reference, 'malformed');
      else if (chosen) {
        settle(reference, 'superseded');
        report(`${reference}: not imported, ${label} uses ${chosen.reference}`);
      } else chosen = document;
    }
    if (!chosen) continue;
    const { reference, ttml } = chosen;
    if (reference !== recorded) report(`${reference}: matched to ${label} by its video ID`);
    users.set(reference, [...(users.get(reference) || []), label]);
    const stored = repository.get(track.id);
    if (stored) {
      const same = stored.ttml === ttml;
      settle(reference, same ? 'existing' : 'conflicting');
      if (!same) report(`${reference}: differs from the database, kept the database version`);
      continue;
    }
    // The files do not record where their lyrics came from, so the source stays unknown.
    repository.saveDocument(track.id, ttml);
    written.push({ trackKey: track.id, reference });
    settle(reference, 'imported');
  }

  for (const [reference, labels] of users)
    if (labels.length > 1) {
      counts.sharedFiles++;
      report(`${reference}: used by several tracks: ${labels.join(', ')}`);
    }
  for (const reference of files.keys()) {
    if (outcomes.has(reference)) continue;
    const { error } = load(reference);
    settle(reference, error ? 'malformed' : 'orphaned');
    if (!error) report(`${reference}: orphaned, no track uses it`);
  }
  for (const outcome of outcomes.values()) counts[outcome]++;
  counts.importedTracks = written.length;

  // Compare with the files as they are now, which also detects changes during the migration.
  for (const { trackKey, reference } of written) {
    const original = fs.readFileSync(files.get(reference).file);
    if (!Buffer.from(repository.get(trackKey).ttml, 'utf8').equals(original))
      throw new Error(`Verification failed: ${reference} differs from its stored copy`);
  }
  if (rank.reduce((sum, outcome) => sum + counts[outcome], 0) !== files.size)
    throw new Error('Verification failed: some files are unaccounted for');
  return counts;
}

function fingerprint(indexPath) {
  const hash = crypto.createHash('sha256');
  for (const { reference, file, regular } of listLyricsFiles(indexPath))
    if (regular) hash.update(`${reference}\0`).update(fs.readFileSync(file)).update('\0');
  return hash.digest('hex');
}

function runImport(file, indexPath, report) {
  const db = openDatabase(file);
  try {
    const pending = pendingLegacySources(indexPath, db);
    if (pending.length)
      throw new Error('JSON data has not been imported yet. Run npm run migrate:sqlite first.');
    return transaction(db, () => {
      const counts = transferLyrics(db, indexPath, report);
      db.prepare(
        `INSERT INTO legacy_imports VALUES(?, ?, ?, ?)
         ON CONFLICT(source) DO UPDATE SET sha256 = excluded.sha256, records = excluded.records,
           imported_at = excluded.imported_at WHERE sha256 <> excluded.sha256`
      ).run(IMPORT_NAME, fingerprint(indexPath), counts.files, new Date().toISOString());
      if (db.prepare('PRAGMA foreign_key_check').all().length)
        throw new Error('Verification failed: broken references');
      if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok')
        throw new Error('Verification failed: database integrity check');
      return counts;
    });
  } finally {
    db.close();
  }
}

// Files can be added or repaired and the import repeated: stored lyrics are never overwritten.
function importLyrics({ indexPath, dryRun = false }) {
  const file = databasePath(indexPath);
  if (!fs.existsSync(file))
    throw new Error(`Library database not found: ${file}. Run npm run migrate:sqlite first.`);
  const issues = [];
  const report = (issue) => issues.push(issue);
  const summary = { database: file, dryRun };

  if (dryRun) {
    // Rehearse on a copy: even upgrading the schema would change the real database.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-dry-run-'));
    try {
      const copy = path.join(directory, 'bot.sqlite');
      const db = new DatabaseSync(file);
      try {
        db.prepare('VACUUM INTO ?').run(copy);
      } finally {
        db.close();
      }
      return { ...summary, ...runImport(copy, indexPath, report), issues };
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }

  const release = lockOfflineLibrary(path.dirname(path.resolve(indexPath)));
  try {
    return { ...summary, ...runImport(file, indexPath, report), issues };
  } finally {
    release();
  }
}

module.exports = { hasPendingLyrics, importLyrics };
