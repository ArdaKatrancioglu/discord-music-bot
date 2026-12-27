const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { libraryCacheDirectory } = require('./libraryPaths');

const POLL_MS = 100;

// Lets one process at a time analyze audio, so that the bot's background worker, a bulk analysis
// and a benchmark neither analyze the same track twice nor compete for the same CPUs. The file
// holds no data: SQLite only provides a portable file lock, which the operating system releases
// even when the process is killed. The library database itself stays unlocked.
class AnalysisLock {
  constructor(indexPath) {
    this.file = path.join(libraryCacheDirectory(indexPath), 'analysis.lock');
    this.db = null;
  }

  tryAcquire() {
    if (this.db) return true;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const db = new DatabaseSync(this.file);
    try {
      db.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE');
      this.db = db;
      return true;
    } catch (error) {
      db.close();
      if (/locked|busy/i.test(error.message)) return false;
      throw error;
    }
  }

  // Returns false only when it was cancelled.
  async acquire({ onWait, isCancelled = () => false } = {}) {
    for (let waited = false; !isCancelled(); waited = true) {
      if (this.tryAcquire()) return true;
      if (!waited) await onWait?.();
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    return false;
  }

  release() {
    this.db?.close();
    this.db = null;
  }
}

module.exports = { AnalysisLock };
