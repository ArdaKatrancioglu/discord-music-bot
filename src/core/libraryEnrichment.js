const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseCachedMp3Filename } = require('../utils/titleUtils');
const { applyMusicMetadata } = require('./youtubeMusicMetadata');
const { libraryMusicDirectory, MEDIA_FILE_PATTERN } = require('./libraryPaths');
const { TrackRepository } = require('../database/trackRepository');

function audioExists(filePath) {
  try {
    return typeof filePath === 'string' && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function relocatedAudioPath(indexPath, track) {
  if (audioExists(track.filePath)) return track.filePath;
  const directories = [libraryMusicDirectory(indexPath), path.dirname(indexPath)];
  if (typeof track.filePath === 'string') {
    const filename = path.posix.basename(track.filePath.replace(/\\/g, '/'));
    for (const directory of directories) {
      const candidate = path.join(directory, filename);
      if (audioExists(candidate)) return candidate;
    }
  }
  const matches = directories.flatMap((directory) =>
    fs.existsSync(directory)
      ? fs
        .readdirSync(directory)
        .filter(
          (filename) =>
            MEDIA_FILE_PATTERN.test(filename) &&
              track.id &&
              parseCachedMp3Filename(filename).id === track.id &&
              audioExists(path.join(directory, filename))
        )
        .map((filename) => path.join(directory, filename))
      : []
  );
  return matches.length === 1 ? matches[0] : track.filePath;
}

function backupDatabase(db, file) {
  const backup = `${file}.backup-${Date.now()}-${crypto.randomUUID()}`;
  db.prepare('VACUUM INTO ?').run(backup);
  return backup;
}

// Repairs audio paths and adds YouTube Music metadata. Each track commits separately,
// so an interrupted run resumes where it stopped.
async function enrichLibrary({
  db,
  databaseFile,
  indexPath,
  dryRun = false,
  resolver,
  batchSize = Infinity,
  offset = 0,
  overwrite = false,
  relocateAudio = false,
  onProgress = () => {}
}) {
  const repository = new TrackRepository(db);
  const entries = repository.entries();
  const tracks = [];
  const stats = {
    tracks: entries.length,
    enriched: 0,
    attempted: 0,
    relocatedAudio: 0,
    missingAudio: 0,
    backup: null
  };
  const update = (key, change) => {
    if (dryRun) return;
    stats.backup ||= backupDatabase(db, databaseFile);
    repository.update(key, change);
  };
  for (const [position, { key, track: source }] of entries.entries()) {
    let track = source;
    if (relocateAudio) {
      const filePath = relocatedAudioPath(indexPath, track);
      if (filePath !== track.filePath) {
        track = { ...track, filePath };
        update(key, (current) => ({ ...current, filePath }));
        stats.relocatedAudio++;
      }
    }
    if (!audioExists(track.filePath)) stats.missingAudio++;
    if (
      resolver &&
      position >= offset &&
      stats.attempted < batchSize &&
      (!track.artist || overwrite)
    ) {
      stats.attempted++;
      const metadata = await resolver.resolve(track);
      if (metadata) {
        track = applyMusicMetadata(track, metadata, { overwrite });
        update(key, (current) => applyMusicMetadata(current, metadata, { overwrite }));
        stats.enriched++;
      }
    }
    tracks.push(track);
    onProgress({ position: position + 1, ...stats });
  }
  return { ...stats, library: tracks };
}

module.exports = { enrichLibrary };
