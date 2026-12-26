const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const musicIndexModule = path.resolve(__dirname, '../src/core/musicIndex.js');
const { normalizeTrack } = require('../src/core/trackModel');
const { importLegacyData } = require('../src/database/legacyImport');
const { openDatabase } = require('../src/database/database');
const { TrackRepository } = require('../src/database/trackRepository');
const { LyricsRepository } = require('../src/database/lyricsRepository');
const lyricsServiceModule = path.resolve(__dirname, '../src/services/lyricsService.js');

test('lyrics are stored for the matching track only and play from SQLite', () => {
  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-music-index-'));
  const dataDirectory = path.join(tempDirectory, 'data');
  fs.mkdirSync(dataDirectory);

  const originalIndex = {
    version: 1,
    tracks: [
      {
        id: 'track-1',
        title: 'Existing title',
        titleSan: 'Existing_title',
        filePath: '/music/track-1.webm',
        url: 'https://example.test/track-1',
        duration: 180
      },
      {
        id: 'track-2',
        title: 'Untouched track',
        titleSan: 'Untouched_track',
        filePath: '/music/track-2.webm',
        url: 'https://example.test/track-2'
      }
    ]
  };
  fs.writeFileSync(
    path.join(dataDirectory, 'index.json'),
    JSON.stringify(originalIndex, null, 2),
    'utf8'
  );
  const legacyText = fs.readFileSync(path.join(dataDirectory, 'index.json'), 'utf8');
  importLegacyData({ indexPath: path.join(dataDirectory, 'index.json') });

  const script = `
    const { updateTrackLyrics, updateTrackLyricsOffset } = require(${JSON.stringify(musicIndexModule)});
    const updated = updateTrackLyrics('track-1', {
      source: 'lrclib',
      status: 'found',
      syncedLyrics: [{ time: 12.34, text: 'First line' }]
    });
    const offsetUpdated = updateTrackLyricsOffset('track-1', 2);
    if (!updated || !offsetUpdated) process.exit(1);
  `;
  const child = spawnSync(process.execPath, ['-e', script], {
    cwd: tempDirectory,
    env: { ...process.env, MUSIC_INDEX_PATH: path.join(dataDirectory, 'index.json') },
    encoding: 'utf8'
  });

  try {
    assert.equal(child.status, 0, child.stderr);
    const db = openDatabase(path.join(dataDirectory, 'bot.sqlite'), { readOnly: true });
    const repository = new TrackRepository(db);
    const updatedIndex = { tracks: repository.list() };
    const stored = new LyricsRepository(db).get(repository.findKey({ id: 'track-1' }));
    const other = new LyricsRepository(db).get(repository.findKey({ id: 'track-2' }));
    db.close();
    assert.match(stored.ttml, /begin="00:00:12\.340"/);
    assert.deepEqual([stored.source, stored.status, other], ['lrclib', 'synced', null]);
    assert.equal(fs.existsSync(path.join(dataDirectory, 'lyrics')), false);
    assert.equal(fs.readFileSync(path.join(dataDirectory, 'index.json'), 'utf8'), legacyText);
    assert.deepEqual(updatedIndex.tracks[0], {
      ...normalizeTrack(originalIndex.tracks[0]),
      lyricsOffset: 2
    });
    assert.deepEqual(updatedIndex.tracks[1], normalizeTrack(originalIndex.tracks[1]));

    const cacheReadScript = `
      const { enableLyrics, disableLyrics } = require(${JSON.stringify(lyricsServiceModule)});
      let fetchCalled = false;
      global.fetch = async () => {
        fetchCalled = true;
        throw new Error('LRCLIB must not be called on a persistent cache hit');
      };
      const rendered = [];

      const track = {
        id: 'track-1',
        title: 'Existing title',
        titleSan: 'Existing_title',
        duration: 180
      };
      const session = {
        currentTrack: track,
        guildId: 'guild-1',
        playbackGeneration: 1,
        lyricsGeneration: 0,
        lyricsEnabled: false,
        player: { state: { resource: { playbackDuration: 13000 } } },
        playerMessage: {
          id: 'message-1',
          channelId: 'channel-1',
          async edit(payload) {
            const description = payload.embeds[0].toJSON().description;
            if (description.includes('First line')) {
              rendered.push(description);
              disableLyrics(session);
            }
            return this;
          }
        }
      };

      (async () => {
        enableLyrics(session, null);
        const task = session.lyricsTask;
        await task;
        if (fetchCalled) process.exit(2);
        if (!rendered[0]?.includes('▶ **First line**')) process.exit(3);
      })().catch(() => process.exit(4));
    `;
    const cacheReadChild = spawnSync(process.execPath, ['-e', cacheReadScript], {
      cwd: tempDirectory,
      env: { ...process.env, MUSIC_INDEX_PATH: path.join(dataDirectory, 'index.json') },
      encoding: 'utf8'
    });
    assert.equal(cacheReadChild.status, 0, cacheReadChild.stderr || cacheReadChild.stdout);
  } finally {
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
});
