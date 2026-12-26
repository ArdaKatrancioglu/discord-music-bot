// TTML files used before lyrics moved into SQLite. They are only read, by the migrations.
const fs = require('fs');
const path = require('path');

const REFERENCE_PATTERN = /^lyrics\/[A-Za-z0-9_-]+\.ttml$/;

function isLyricsReference(reference) {
  return typeof reference === 'string' && REFERENCE_PATTERN.test(reference);
}

// Every TTML file as { reference, file, regular }, including misplaced and unusual ones.
function listLyricsFiles(indexPath) {
  const root = path.dirname(path.resolve(indexPath));
  const directory = path.join(root, 'lyrics');
  if (!fs.existsSync(directory)) return [];
  if (!fs.lstatSync(directory).isDirectory())
    throw new Error(`${directory} must be a real directory, not a link or file`);
  return fs
    .readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => /\.ttml$/i.test(entry.name) && !entry.isDirectory())
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      const reference = path.relative(root, file).split(path.sep).join('/');
      return { reference, file, regular: entry.isFile() };
    })
    .sort((a, b) => (a.reference < b.reference ? -1 : 1));
}

module.exports = { isLyricsReference, listLyricsFiles };
