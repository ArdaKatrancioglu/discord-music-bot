// The directory of temporary downloads: which files in it belong to the download service, whether
// its location is safe to clean, and how much of it is spoken for.
//
// Every request has a folder _temp_download_<user>_<timestamp> with its MP3 files and its archive.
// The folder goes as a whole when the link ends.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { config, downloadDirectory } = require('../core/downloadConfig');
const {
  libraryCacheDirectory,
  libraryMusicDirectory,
  resolveIndexPath
} = require('../core/libraryPaths');

const REQUEST_DIRECTORY = /^_temp_download_[\w.-]+_\d+$/;
// Unfinished archives of earlier versions.
const LEGACY_PARTS_DIRECTORY = '.parts';
const OWNED_NAME = /^music-download-(\d+)\.zip$/;
// An unfinished archive, or a converted track.
const WORK_NAME = /^music-download-(\d+)(?:\.zip\.part|-\d+\.mp3)$/;
// Archives of earlier versions. Too generic to claim a file by its name alone.
const LEGACY_NAME = /^\d+\.zip$/;

const archiveName = (requestId) => `music-download-${requestId}.zip`;
const ownerOf = (name) => Number((OWNED_NAME.exec(name) || WORK_NAME.exec(name))?.[1]) || null;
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
  fs.mkdirSync(downloadDirectory(), { recursive: true });
}

// Request ID -> name of its folder, while this process prepares it.
const requestDirectories = new Map();

function createRequestDirectory(requestId, username) {
  prepareDirectory();
  const user =
    String(username)
      .replace(/[^\w.-]/g, '_')
      .slice(0, 40) || 'user';
  for (let timestamp = Date.now(); ; timestamp++) {
    const name = `_temp_download_${user}_${timestamp}`;
    try {
      fs.mkdirSync(path.join(downloadDirectory(), name));
      requestDirectories.set(requestId, name);
      return;
    } catch (error) {
      // Another request of the same user in the same millisecond.
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

// A stored archive path must be "<request folder>/<archive>" or, from earlier versions, a plain
// archive name; anything else (traversal, absolute paths) is never served and never deleted.
function resolveArchivePath(stored) {
  if (typeof stored !== 'string') return null;
  const names = stored.split('/');
  const name = names.pop();
  if (!isRecordedName(name) || names.length > 1) return null;
  if (names.length && !REQUEST_DIRECTORY.test(names[0])) return null;
  return path.join(downloadDirectory(), ...names, name);
}

const storedArchivePath = (requestId) =>
  `${requestDirectories.get(requestId)}/${archiveName(requestId)}`;
const archiveFilePath = (requestId) => resolveArchivePath(storedArchivePath(requestId));
const partFilePath = (requestId) => `${archiveFilePath(requestId)}.part`;
const trackFilePath = (requestId, number) =>
  path.join(path.dirname(archiveFilePath(requestId)), `music-download-${requestId}-${number}.mp3`);

// The folders this service creates; links are not followed.
async function listDirectories() {
  const entries = await fsp.readdir(downloadDirectory(), { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => name)
    .filter((name) => REQUEST_DIRECTORY.test(name) || name === LEGACY_PARTS_DIRECTORY);
}

// Only empty folders go, so a file somebody else put there is safe.
async function removeEmptyDirectories() {
  for (const name of await listDirectories()) {
    if ([...requestDirectories.values()].includes(name)) continue;
    await fsp.rmdir(path.join(downloadDirectory(), name)).catch(() => {});
  }
}

// The request is no longer being prepared. Its files stay for its link, unless it failed.
async function closeRequestDirectory(requestId, { discard }) {
  const name = requestDirectories.get(requestId);
  if (!name) return;
  requestDirectories.delete(requestId);
  if (!discard) return;
  const directory = path.join(downloadDirectory(), name);
  for (const file of await fsp.readdir(directory).catch(() => []))
    if (ownerOf(file) === requestId) await fsp.unlink(path.join(directory, file)).catch(() => {});
  await fsp.rmdir(directory).catch(() => {});
}

// Every regular file in the directory and in its request folders: { name, filePath, size, mtimeMs }.
async function listFiles() {
  const root = downloadDirectory();
  const directories = [root, ...(await listDirectories()).map((name) => path.join(root, name))];
  const describe = async (directory, name) => {
    const filePath = path.join(directory, name);
    const stats = await fsp.lstat(filePath).catch(() => null);
    return stats?.isFile() ? [{ name, filePath, size: stats.size, mtimeMs: stats.mtimeMs }] : [];
  };
  const files = await Promise.all(
    directories.map(async (directory) => {
      const names = await fsp.readdir(directory).catch(() => []);
      return (await Promise.all(names.map((name) => describe(directory, name)))).flat();
    })
  );
  return files.flat();
}

async function getStorageUsage() {
  return (await listFiles()).reduce((total, { size }) => total + size, 0);
}

// Requests being prepared by this process. Cleanup leaves their rows and files alone, however long
// they take.
const activeRequests = new Set();

// Request ID -> bytes promised to a request that is not finished. It counts with all of them, and
// its unfinished files do not count again.
const reservations = new Map();
let lastReservation = Promise.resolve();

// Reservations are decided one after another, so two requests cannot both take the last space.
// Another reservation of the same request replaces a smaller one.
function reserveStorage(requestId, wanted) {
  const decide = async () => {
    const bytes = Math.max(wanted, reservations.get(requestId) || 0);
    // A release during the check only leaves more room than assumed.
    const held = new Map(reservations);
    held.delete(requestId);
    let used = bytes;
    let written = 0;
    for (const size of held.values()) used += size;
    for (const file of await listFiles()) {
      const owner = ownerOf(file.name);
      if (owner === requestId) written += file.size;
      else if (!held.has(owner)) used += file.size;
    }
    if (used > config.maxStorageBytes) return false;
    const disk = await fsp.statfs(downloadDirectory()).catch(() => null);
    if (disk && disk.bavail * disk.bsize < bytes - written) return false;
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
  activeRequests,
  archiveFilePath,
  closeRequestDirectory,
  createRequestDirectory,
  directoryProblem,
  getStorageUsage,
  listFiles,
  ownerOf,
  partFilePath,
  prepareDirectory,
  releaseStorage,
  removeEmptyDirectories,
  reserveStorage,
  resolveArchivePath,
  storedArchivePath,
  trackFilePath
};
