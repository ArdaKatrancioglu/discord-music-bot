// The directory of temporary archives: which files in it belong to the download service, whether
// its location is safe to clean, and how much of it is spoken for.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { config, downloadDirectory } = require('../core/downloadConfig');
const { libraryCacheDirectory, libraryMusicDirectory, resolveIndexPath } = require('../core/libraryPaths');

const PARTS_DIRECTORY = '.parts';
const OWNED_NAME = /^music-download-(\d+)\.zip$/;
// Archives of earlier versions. Too generic to claim a file by its name alone.
const LEGACY_NAME = /^\d+\.zip$/;

const archiveName = (requestId) => `music-download-${requestId}.zip`;
const ownerOf = (name) => Number(OWNED_NAME.exec(name)?.[1]) || null;
const isRecordedName = (name) => OWNED_NAME.test(name) || LEGACY_NAME.test(name);

// Follows links for the part of the path that exists, so a link cannot hide an overlap.
function realPath(target) {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    const parent = path.dirname(resolved);
    return parent === resolved ? resolved : path.join(realPath(parent), path.basename(resolved));
  }
}

function contains(parent, child) {
  const relative = path.relative(parent, child);
  return !relative || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..');
}

// Why the configured directory must not be used, or null. Cleanup deletes files there, so it may
// not be, contain or lie inside anything the bot has to keep.
function directoryProblem(directory = downloadDirectory()) {
  const target = realPath(directory);
  const indexPath = resolveIndexPath();
  const dataRoot = realPath(path.dirname(indexPath));
  const music = realPath(libraryMusicDirectory(indexPath));
  const cache = realPath(libraryCacheDirectory(indexPath));
  if (target === path.parse(target).root) return 'it is a filesystem root';
  if (contains(target, realPath(process.cwd()))) return 'it contains the application';
  if (contains(target, dataRoot)) return 'it contains the library data';
  for (const kept of [music, cache])
    if (contains(target, kept) || contains(kept, target)) return 'it overlaps the music library';
  if (fs.existsSync(target) && !fs.statSync(target).isDirectory()) return 'it is not a directory';
  return null;
}

function prepareDirectory() {
  const problem = directoryProblem();
  if (problem) throw new Error(`DOWNLOAD_DIR cannot be used: ${problem}`);
  fs.mkdirSync(path.join(downloadDirectory(), PARTS_DIRECTORY), { recursive: true });
}

// A stored archive path must be a plain name this service gives out; anything else (traversal,
// absolute paths) is never served and never deleted.
function resolveArchivePath(name) {
  if (typeof name !== 'string' || !isRecordedName(name)) return null;
  return path.join(downloadDirectory(), name);
}

const archiveFilePath = (requestId) => path.join(downloadDirectory(), archiveName(requestId));
const partFilePath = (requestId) =>
  path.join(downloadDirectory(), PARTS_DIRECTORY, archiveName(requestId));

// Every regular file in the directory: { name, filePath, size, mtimeMs }.
async function listFiles() {
  const root = downloadDirectory();
  const files = [];
  for (const directory of [root, path.join(root, PARTS_DIRECTORY)]) {
    const names = await fsp.readdir(directory).catch(() => []);
    for (const name of names) {
      const filePath = path.join(directory, name);
      const stats = await fsp.lstat(filePath).catch(() => null);
      if (stats?.isFile()) files.push({ name, filePath, size: stats.size, mtimeMs: stats.mtimeMs });
    }
  }
  return files;
}

async function getStorageUsage() {
  return (await listFiles()).reduce((total, { size }) => total + size, 0);
}

// Requests being prepared by this process. Cleanup leaves their rows and files alone, however long
// they take.
const activeRequests = new Set();

// Request ID -> bytes promised to an archive that is not finished. A reserved archive counts with
// its full size and its unfinished file does not count again.
const reservations = new Map();
let lastReservation = Promise.resolve();

// Reservations are decided one after another, so two requests cannot both take the last space.
function reserveStorage(requestId, bytes) {
  const decide = async () => {
    // A release during the check only leaves more room than assumed.
    const held = new Map(reservations);
    let used = bytes;
    for (const size of held.values()) used += size;
    for (const file of await listFiles()) if (!held.has(ownerOf(file.name))) used += file.size;
    if (used > config.maxStorageBytes) return false;
    const disk = await fsp.statfs(downloadDirectory()).catch(() => null);
    if (disk && disk.bavail * disk.bsize < bytes) return false;
    reservations.set(requestId, bytes);
    return true;
  };
  const decision = lastReservation.then(decide);
  lastReservation = decision.catch(() => {});
  return decision;
}

function releaseStorage(requestId) {
  reservations.delete(requestId);
}

module.exports = {
  PARTS_DIRECTORY,
  activeRequests,
  archiveFilePath,
  archiveName,
  directoryProblem,
  getStorageUsage,
  listFiles,
  ownerOf,
  partFilePath,
  prepareDirectory,
  releaseStorage,
  reserveStorage,
  resolveArchivePath
};
