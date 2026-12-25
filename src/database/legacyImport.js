// One-time transfer of the JSON files used before SQLite. The JSON files are only ever read.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isDeepStrictEqual } = require('util');
const { databasePath, libraryDataFile, MEDIA_FILE_PATTERN } = require('../core/libraryPaths');
const { lyricsFile, readLyrics, writeLyrics } = require('../core/lyricsStore');
const { createTtml } = require('../core/ttml');
const { lockOfflineLibrary } = require('../core/offlineGuard');
const { normalizeTrack } = require('../core/trackModel');
const { openDatabase, transaction } = require('./database');
const { TrackRepository } = require('./trackRepository');
const { MusicMetadataRepository } = require('./musicMetadataRepository');
const { AnalyticsRepository, RECENT_EVENT_LIMIT } = require('./analyticsRepository');

const TEXT_FIELDS = [
  'id',
  'title',
  'artist',
  'album',
  'videoTitle',
  'displayTitle',
  'titleSan',
  'filePath',
  'url',
  'thumbnail',
  'artworkUrl',
  'musicId',
  'metadataSource'
];
const NUMBER_FIELDS = ['year', 'duration', 'lyricsOffset'];
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isCount = (value) => Number.isFinite(value) && value >= 0;
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function parseLibrary(text) {
  const library = JSON.parse(text);
  if (!library || !Array.isArray(library.tracks))
    throw new Error('Invalid library: expected tracks array');
  return library;
}

function readLibrary(indexPath) {
  return parseLibrary(fs.readFileSync(indexPath, 'utf8'));
}

function legacySources(indexPath) {
  return [
    { name: 'library', file: path.resolve(indexPath) },
    { name: 'music-metadata', file: libraryDataFile(indexPath, 'youtube-music-cache.json') },
    { name: 'analytics', file: libraryDataFile(indexPath, 'analytics.json') }
  ].filter((source) => fs.existsSync(source.file));
}

function importedSources(db) {
  const rows = db.prepare('SELECT * FROM legacy_imports').all();
  return new Map(rows.map((row) => [row.source, row]));
}

// JSON files that hold data the database has not received. db is null before it exists.
function pendingLegacySources(indexPath, db) {
  const imported = db ? importedSources(db) : new Map();
  return legacySources(indexPath).filter((source) => !imported.has(source.name));
}

// Makes one legacy record storable, reporting every value that cannot be kept.
function cleanTrack(source, label, report) {
  const track = { ...source };
  for (const field of TEXT_FIELDS) {
    const value = track[field];
    if (value === null || value === undefined || typeof value === 'string') continue;
    if (typeof value === 'number') track[field] = String(value);
    else {
      report(`${label}: dropped ${field}, expected text`);
      track[field] = null;
    }
  }
  for (const field of NUMBER_FIELDS) {
    const value = track[field];
    if (value === null || value === undefined || Number.isFinite(value)) continue;
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value)))
      track[field] = Number(value);
    else {
      report(`${label}: dropped ${field}, expected a number`);
      track[field] = null;
    }
  }
  if (track.artists !== undefined && track.artists !== null) {
    const valid = (Array.isArray(track.artists) ? track.artists : []).filter(
      (artist) =>
        typeof artist?.name === 'string' && (artist.id ?? '') === String(artist.id ?? '')
    );
    if (!Array.isArray(track.artists) || valid.length !== track.artists.length)
      report(`${label}: dropped malformed artists`);
    track.artists = valid.map(({ id, name }) => ({ id: id ?? null, name }));
  }
  track.id ||= null;
  track.filePath ||= null;
  return track;
}

function importedLyrics(indexPath, source, track, label, { dryRun, report }) {
  const { lyrics } = source;
  if (isObject(lyrics)) {
    // Libraries older than version 2 embedded lyrics in the index.
    if (!createTtml(lyrics, track.duration)) return null;
    if (!/^[A-Za-z0-9_-]+$/.test(track.id || '')) {
      report(`${label}: embedded lyrics have no usable track ID and stay only in the JSON file`);
      return null;
    }
    return dryRun ? `lyrics/${track.id}.ttml` : writeLyrics(indexPath, track, lyrics);
  }
  if (typeof lyrics !== 'string' || !lyrics) return null;
  if (!lyricsFile(indexPath, lyrics)) {
    report(`${label}: dropped invalid lyrics path`);
    return null;
  }
  // Keep the reference: the bot already refetches lyrics whose file is missing or corrupt.
  if (!readLyrics(indexPath, lyrics)) report(`${label}: ${lyrics} is missing or unreadable`);
  return lyrics;
}

// NULL and absent mean the same thing for every track field.
function comparable(track) {
  return Object.fromEntries(
    Object.entries(track).filter(
      ([key, value]) => value !== null && value !== undefined && !(key === 'artists' && !value.length)
    )
  );
}

function importLibrary(db, text, { indexPath, dryRun, report }) {
  const library = parseLibrary(text);
  for (const key of Object.keys(library))
    if (!['version', 'tracks'].includes(key)) report(`library: ignored unknown field ${key}`);
  const repository = new TrackRepository(db);
  const before = repository.count();
  const written = new Map();
  const result = {
    records: library.tracks.length,
    imported: 0,
    merged: 0,
    existing: 0,
    skipped: 0,
    missingAudio: 0
  };

  library.tracks.forEach((source, position) => {
    const label = `track ${position + 1}${source?.id ? ` (${source.id})` : ''}`;
    if (!isObject(source) || !(source.id || source.filePath || source.title || source.titleSan)) {
      report(`${label}: skipped, nothing identifies it`);
      result.skipped++;
      return;
    }
    const track = normalizeTrack(cleanTrack(source, label, report));
    track.lyrics = importedLyrics(indexPath, source, track, label, { dryRun, report });
    const key = repository.findDuplicateKey(track);
    if (key === null) {
      written.set(repository.write(track), track);
      result.imported++;
    } else if (written.has(key)) {
      // Lookups always returned the first of several duplicates, so its values win.
      const merged = { ...track, ...comparable(written.get(key)) };
      repository.write(merged, key);
      written.set(key, merged);
      report(`${label}: merged into an earlier record of the same track`);
      result.merged++;
    } else {
      report(`${label}: already in the database, kept the database version`);
      result.existing++;
    }
  });

  if (repository.count() !== before + result.imported)
    throw new Error('Verification failed: unexpected number of tracks');
  for (const [key, expected] of written) {
    if (!expected.filePath || !fs.existsSync(expected.filePath)) result.missingAudio++;
    if (!isDeepStrictEqual(comparable(repository.findByKey(key)), comparable(expected)))
      throw new Error(`Verification failed: track ${expected.id || expected.title} differs`);
  }
  if (result.missingAudio)
    report(`library: ${result.missingAudio} track(s) have no audio file at their recorded path`);
  return result;
}

function importMusicMetadata(db, text, { report }) {
  const entries = JSON.parse(text);
  if (!isObject(entries)) throw new Error('expected an object');
  const repository = new MusicMetadataRepository(db);
  const result = { records: Object.keys(entries).length, imported: 0, existing: 0, skipped: 0 };
  for (const [videoId, entry] of Object.entries(entries)) {
    const metadata = entry?.metadata ?? null;
    if (!Number.isSafeInteger(entry?.at) || !(metadata === null || isObject(metadata))) {
      report(`metadata cache ${videoId}: skipped malformed entry`);
      result.skipped++;
    } else if (repository.get(videoId)) result.existing++;
    else {
      repository.set(videoId, { at: entry.at, metadata });
      if (!isDeepStrictEqual(repository.get(videoId), { at: entry.at, metadata }))
        throw new Error(`Verification failed: cached metadata for ${videoId} differs`);
      result.imported++;
    }
  }
  return result;
}

function parseAnalytics(text, report) {
  const source = JSON.parse(text);
  if (!isObject(source)) throw new Error('expected an object');
  const counters = [];
  const attempts = [];
  const addCounters = (scope, values, ignored = []) => {
    for (const [name, value] of Object.entries(isObject(values) ? values : {})) {
      if (ignored.includes(name)) continue;
      if (isCount(value) && name) counters.push({ scope, name, value });
      else report(`analytics ${scope}.${name}: skipped, expected a count`);
    }
  };
  const addAttempts = (pipeline, cookieMode, strategy, value) => {
    if (!isObject(value)) return;
    const label = `analytics ${pipeline}.${cookieMode}${strategy && `.${strategy}`}`;
    const counter = { name: typeof value.name === 'string' ? value.name : null, errors: {} };
    for (const field of ['attempts', 'successes', 'failures', 'totalDurationMs', 'totalBytes']) {
      if (value[field] !== undefined && !isCount(value[field]))
        report(`${label}.${field}: reset, expected a count`);
      counter[field] = isCount(value[field]) ? value[field] : 0;
    }
    for (const [name, count] of Object.entries(isObject(value.errors) ? value.errors : {})) {
      if (isCount(count)) counter.errors[name] = count;
      else report(`${label}.errors.${name}: skipped, expected a count`);
    }
    attempts.push({ key: { pipeline, cookieMode, strategy }, counter });
  };

  const maps = [
    'totals',
    'cacheHitsBySource',
    'playOutcomesBySource',
    'playFailuresByReason',
    'playbackBySource'
  ];
  for (const scope of maps) addCounters(scope, source[scope]);
  for (const pipeline of ['metadata', 'downloads']) {
    addCounters(pipeline, source[pipeline], ['attempts']);
    for (const cookieMode of ['withoutCookies', 'withCookies']) {
      const value = source[pipeline]?.attempts?.[cookieMode];
      if (pipeline === 'metadata') addAttempts(pipeline, cookieMode, '', value);
      else
        for (const [strategy, counter] of Object.entries(isObject(value) ? value : {}))
          addAttempts(pipeline, cookieMode, strategy, counter);
    }
  }
  const known = [
    ...maps,
    'metadata',
    'downloads',
    'recentEvents',
    'version',
    'createdAt',
    'updatedAt'
  ];
  for (const key of Object.keys(source))
    if (!known.includes(key)) report(`analytics: ignored unknown field ${key}`);

  const events = (Array.isArray(source.recentEvents) ? source.recentEvents : [])
    .filter((event) => {
      const valid = typeof event?.at === 'string' && typeof event?.type === 'string';
      if (!valid) report('analytics: skipped malformed recent event');
      return valid;
    })
    .slice(-RECENT_EVENT_LIMIT);
  const time = (value) => (typeof value === 'string' && value ? value : undefined);
  return {
    counters,
    attempts,
    events,
    createdAt: time(source.createdAt),
    updatedAt: time(source.updatedAt)
  };
}

function importAnalytics(db, text, { report }) {
  const repository = new AnalyticsRepository(db);
  const parsed = parseAnalytics(text, report);
  const records = parsed.counters.length + parsed.attempts.length + parsed.events.length;
  if (repository.read().createdAt) {
    // Adding the old counts to newer ones could count the same activity twice.
    report('analytics: the database already has statistics, kept them');
    return { records, imported: 0, existing: records };
  }
  const now = new Date().toISOString();
  repository.touch(parsed.updatedAt || now, parsed.createdAt || parsed.updatedAt || now);
  for (const { scope, name, value } of parsed.counters) repository.increment(scope, name, value);
  for (const { key, counter } of parsed.attempts) repository.addAttempts(key, counter);
  for (const event of parsed.events) repository.addEvent(event);

  const stored = repository.read();
  const counterKey = ({ scope, name, value }) => JSON.stringify([scope, name, value]);
  const sorted = (rows) => rows.map(counterKey).sort();
  const errorCount = (counters) => counters.reduce((sum, count) => sum + count, 0);
  const matches =
    isDeepStrictEqual(sorted(stored.counters), sorted(parsed.counters)) &&
    stored.attempts.length === parsed.attempts.length &&
    parsed.attempts.every(({ key, counter }) =>
      stored.attempts.some(
        (row) =>
          row.pipeline === key.pipeline &&
          row.cookie_mode === key.cookieMode &&
          row.strategy === key.strategy &&
          row.attempts === counter.attempts &&
          row.successes === counter.successes &&
          row.failures === counter.failures &&
          row.total_duration_ms === counter.totalDurationMs &&
          row.total_bytes === counter.totalBytes
      )
    ) &&
    errorCount(stored.errors.map((row) => row.count)) ===
      errorCount(parsed.attempts.flatMap(({ counter }) => Object.values(counter.errors))) &&
    isDeepStrictEqual(stored.events, parsed.events);
  if (!matches) throw new Error('Verification failed: stored analytics differ');
  return { records, imported: records, existing: 0 };
}

const IMPORTERS = {
  library: importLibrary,
  'music-metadata': importMusicMetadata,
  analytics: importAnalytics
};

function importSource(db, source, bytes, context) {
  try {
    return IMPORTERS[source.name](db, bytes.toString('utf8'), context);
  } catch (error) {
    // Statistics and cached lookups were already discarded when corrupt; the library never is.
    if (source.name !== 'library' && error instanceof SyntaxError) {
      context.report(`${source.file}: not valid JSON, starting empty (file kept)`);
      return { records: 0, imported: 0, corrupt: true };
    }
    throw new Error(`${source.file}: ${error.message}`, { cause: error });
  }
}

class DryRunRollback extends Error {}

function importLegacyData({ indexPath, dryRun = false }) {
  const file = databasePath(indexPath);
  const existed = fs.existsSync(file);
  const issues = [];
  const report = { database: file, dryRun, sources: {}, issues };
  // Locking opens the search database, so a preview must not do it.
  const release = dryRun ? () => {} : lockOfflineLibrary(path.dirname(path.resolve(indexPath)));
  let db;
  let complete = false;
  try {
    // Importing now would record audio paths that migrate:layout is about to change.
    const root = path.dirname(path.resolve(indexPath));
    if (fs.readdirSync(root).some((name) => MEDIA_FILE_PATTERN.test(name)))
      throw new Error('Legacy flat media layout detected. Run npm run migrate:layout first.');
    if (!existed && !legacySources(indexPath).length)
      throw new Error(`No JSON data found beside ${path.resolve(indexPath)}`);
    db = openDatabase(dryRun && !existed ? ':memory:' : file);
    const imported = importedSources(db);
    for (const source of legacySources(indexPath)) {
      const previous = imported.get(source.name);
      if (!previous) continue;
      report.sources[source.name] = { alreadyImported: previous.imported_at };
      if (previous.sha256 !== sha256(fs.readFileSync(source.file)))
        issues.push(`${source.file}: changed after it was imported; the changes are ignored`);
    }

    const pending = pendingLegacySources(indexPath, db);
    try {
      transaction(db, () => {
        const context = { indexPath, dryRun, report: (issue) => issues.push(issue) };
        const remember = db.prepare('INSERT INTO legacy_imports VALUES(?, ?, ?, ?)');
        for (const source of pending) {
          const bytes = fs.readFileSync(source.file);
          const hash = sha256(bytes);
          const result = importSource(db, source, bytes, context);
          report.sources[source.name] = result;
          if (sha256(fs.readFileSync(source.file)) !== hash)
            throw new Error(`${source.file} changed during the migration. Stop the bot first.`);
          remember.run(source.name, hash, result.records, new Date().toISOString());
        }
        if (db.prepare('PRAGMA foreign_key_check').all().length)
          throw new Error('Verification failed: broken references');
        if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok')
          throw new Error('Verification failed: database integrity check');
        if (dryRun) throw new DryRunRollback();
      });
    } catch (error) {
      if (!(error instanceof DryRunRollback)) throw error;
    }
    complete = true;
    return report;
  } finally {
    db?.close();
    release();
    // Leave no half-created database behind; an existing one was rolled back.
    if (!complete && !existed && !dryRun)
      for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
  }
}

module.exports = { importLegacyData, pendingLegacySources, readLibrary };
