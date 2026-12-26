const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { MIGRATIONS } = require('./schema');

function transaction(db, operation) {
  // IMMEDIATE takes the write lock up front, so a read-then-write cannot fail halfway.
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    // SQLite already rolled back on some errors (for example a full disk).
    if (db.isTransaction !== false) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Report the original failure instead.
      }
    }
    throw error;
  }
}

function schemaVersion(db) {
  return db.prepare('PRAGMA user_version').get().user_version;
}

function migrateSchema(db, migrations = MIGRATIONS) {
  const assertSupported = () => {
    const version = schemaVersion(db);
    if (version > migrations.length)
      throw new Error(
        `Database schema version ${version} is newer than this bot supports (${migrations.length}). Update the bot.`
      );
    return version;
  };
  if (assertSupported() === migrations.length) return;
  transaction(db, () => {
    // Re-read under the write lock: another process may have just migrated.
    for (let version = assertSupported(); version < migrations.length; version++) {
      db.exec(migrations[version]);
      db.exec(`PRAGMA user_version = ${version + 1}`);
    }
  });
}

function openDatabase(file, { readOnly = false } = {}) {
  if (file !== ':memory:' && !readOnly) fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { readOnly });
  try {
    // The bot is the only regular writer. The timeout only matters while a maintenance
    // script commits, and is short because waiting blocks audio.
    db.exec('PRAGMA busy_timeout = 1000; PRAGMA foreign_keys = ON;');
    if (readOnly) {
      if (schemaVersion(db) !== MIGRATIONS.length)
        throw new Error(
          'Database schema is not current. Start the bot once, or run npm run migrate:lyrics, to update it.'
        );
    } else {
      // NORMAL avoids an fsync per commit. A power cut can drop the last commits, not corrupt.
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      migrateSchema(db);
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

module.exports = { migrateSchema, openDatabase, schemaVersion, transaction };
