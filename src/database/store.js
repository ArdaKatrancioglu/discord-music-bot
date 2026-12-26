const fs = require('fs');
const { databasePath, resolveIndexPath } = require('../core/libraryPaths');
const { openDatabase } = require('./database');
const { pendingLegacySources } = require('./legacyImport');
const { hasPendingLyrics } = require('./lyricsImport');

let database;

// Opens a library's database, refusing to work beside legacy files it has not received.
function openLibraryDatabase(indexPath, { create = false, readOnly = false } = {}) {
  const file = databasePath(indexPath);
  const opened = fs.existsSync(file) ? openDatabase(file, { readOnly }) : null;
  const pending = pendingLegacySources(indexPath, opened);
  if (pending.length) {
    opened?.close();
    throw new Error(
      `Unmigrated JSON data detected (${pending.map((source) => source.file).join(', ')}). ` +
        'Stop the bot and run npm run migrate:sqlite before starting it.'
    );
  }
  // Starting without them would download lyrics again that are already in the library.
  if (opened && hasPendingLyrics(indexPath, opened)) {
    opened.close();
    throw new Error(
      'Lyrics files have not been imported. Stop the bot and run npm run migrate:lyrics before starting it.'
    );
  }
  if (!opened && !create) throw new Error(`Library database not found: ${file}`);
  return opened || openDatabase(file);
}

// The bot's single shared connection, opened on first use.
function getDatabase() {
  database ||= openLibraryDatabase(resolveIndexPath(), { create: true });
  return database;
}

function closeDatabase() {
  database?.close();
  database = undefined;
}

module.exports = { closeDatabase, getDatabase, openLibraryDatabase };
