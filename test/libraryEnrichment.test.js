const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { enrichLibrary } = require('../src/core/libraryEnrichment');
const { openDatabase } = require('../src/database/database');
const { TrackRepository } = require('../src/database/trackRepository');
const { parseCachedMp3Filename } = require('../src/utils/titleUtils');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'library-enrichment-'));
  const databaseFile = path.join(directory, 'bot.sqlite');
  const audio = path.join(directory, 'music', 'bpOSxM0rNPM_original_title.webm');
  fs.mkdirSync(path.dirname(audio));
  fs.writeFileSync(audio, 'untouched audio bytes');
  const db = openDatabase(databaseFile);
  t.after(() => {
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const repository = new TrackRepository(db);
  repository.insertMany([
    { id: 'bpOSxM0rNPM', title: 'Artist - Song', filePath: 'C:\\old\\bpOSxM0rNPM_original_title.webm' },
    { id: 'plaintrack1', title: 'Plain song' },
    { id: 'nomusic1234', title: 'A movie' }
  ]);
  const options = { db, databaseFile, indexPath: path.join(directory, 'index.json') };
  return { directory, audio, repository, options };
}
const resolver = {
  resolve: async (track) => ({ title: `Clean ${track.id}`, artist: 'Actual artist' })
};

test('dry run changes nothing and batch enrichment resumes', async (t) => {
  const { directory, repository, options } = fixture(t);
  const before = repository.list();
  const files = fs.readdirSync(directory).sort();
  const dry = await enrichLibrary({ ...options, dryRun: true, resolver, relocateAudio: true });
  assert.equal(dry.enriched, 3);
  assert.equal(dry.relocatedAudio, 1);
  assert.deepEqual(repository.list(), before);
  assert.deepEqual(fs.readdirSync(directory).sort(), files);

  const first = await enrichLibrary({ ...options, resolver, batchSize: 1 });
  assert.equal(first.enriched, 1);
  assert.equal(repository.list()[0].videoTitle, 'Artist - Song');
  await enrichLibrary({ ...options, resolver, batchSize: 1 });
  assert.equal(repository.list()[1].artist, 'Actual artist');
  assert.equal(repository.list()[2].artist, null);
});

test('interrupted enrichment keeps completed tracks and changes made meanwhile', async (t) => {
  const { repository, options } = fixture(t);
  let calls = 0;
  await assert.rejects(
    enrichLibrary({
      ...options,
      resolver: {
        resolve: async (track) => {
          if (++calls === 2) throw new Error('interrupted');
          repository.setLyricsOffset(track, 3);
          return { title: 'Clean', artist: 'Artist' };
        }
      }
    }),
    /interrupted/
  );
  const [track] = repository.list();
  assert.equal(track.title, 'Clean');
  assert.equal(track.lyricsOffset, 3);
});

test('relocation only uses existing audio and backs up the previous database', async (t) => {
  const { audio, repository, options } = fixture(t);
  const [original] = repository.list();
  const result = await enrichLibrary({ ...options, relocateAudio: true });
  assert.equal(result.relocatedAudio, 1);
  assert.equal(result.missingAudio, 2);
  assert.equal(repository.list()[0].filePath, audio);
  assert.equal(repository.list()[1].filePath, null, 'missing files must not receive invented paths');
  const backup = openDatabase(result.backup, { readOnly: true });
  assert.deepEqual(new TrackRepository(backup).list()[0], original);
  backup.close();
  const repeat = await enrichLibrary({ ...options, relocateAudio: true });
  assert.equal(repeat.relocatedAudio, 0);
  assert.equal(repeat.backup, null);
});

test('filename parsing preserves an 11-character YouTube ID with underscores for every audio extension', () => {
  for (const extension of ['webm', 'm4a', 'mp3']) {
    assert.deepEqual(parseCachedMp3Filename(`D9G1VOjN_84_Original_video_title.${extension}`), {
      id: 'D9G1VOjN_84',
      titleSan: 'Original_video_title',
      title: 'Original video title'
    });
  }
});
