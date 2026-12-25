const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

// A running bot holds its search database open. Taking exclusive locks proves it is stopped.
// Returns a function that releases the locks.
function lockOfflineLibrary(root, { except } = {}) {
  const guards = [];
  const release = () => guards.forEach((db) => db.close());
  try {
    for (const name of ['search.sqlite', '.bot-data/search.sqlite', 'cache/search.sqlite']) {
      const file = path.join(root, name);
      if (file === except || !fs.existsSync(file) || !fs.lstatSync(file).isFile()) continue;
      const db = new DatabaseSync(file);
      guards.push(db);
      db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; ROLLBACK;');
    }
    return release;
  } catch (error) {
    release();
    if (/database is locked|database is busy/i.test(error.message))
      throw new Error('Stop the bot before migrating its data.', { cause: error });
    throw error;
  }
}

module.exports = { lockOfflineLibrary };
