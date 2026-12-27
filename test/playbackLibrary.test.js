const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Exercise the existing playback coordinator with voice output and Discord UI mocked.
const voicePath = require.resolve('@discordjs/voice');
const voice = require(voicePath);
const resources = [];
require.cache[voicePath].exports = {
  ...voice,
  createAudioResource(filePath, options) {
    const resource = { filePath, options };
    resources.push(resource);
    return resource;
  }
};
const ui = require('../src/services/playerUiService');
ui.startPlayerUi = async () => {};
const { sessions, playNext } = require('../src/core/sessionManager');
const { normalizeTrack } = require('../src/core/trackModel');

test('migrated songs and non-music videos play using their original downloaded path and ID', async () => {
  for (const source of [
    {
      id: 'bpOSxM0rNPM',
      title: 'Song',
      artist: 'Artist',
      videoTitle: 'Official Video',
      filePath: '/original/song.webm',
      url: 'https://youtube.com/watch?v=bpOSxM0rNPM',
      lyrics: 'lyrics/bpOSxM0rNPM.ttml'
    },
    { id: 'nonmusic123', title: 'Movie', filePath: '/original/movie.mp3' }
  ]) {
    const track = normalizeTrack(source);
    let played;
    const session = {
      guildId: source.id,
      queue: [track],
      currentTrack: null,
      playbackGeneration: 0,
      lyricsGeneration: 0,
      lyricsEnabled: false,
      recentHistory: [],
      player: {
        play(resource) {
          played = resource;
        }
      }
    };
    sessions.set(source.id, session);
    try {
      await playNext(source.id);
      assert.equal(session.currentTrack.id, source.id);
      assert.equal(played.filePath, source.filePath);
      assert.equal(
        played.options.inputType,
        source.filePath.endsWith('.webm') ? voice.StreamType.WebmOpus : voice.StreamType.Arbitrary
      );
      assert.equal(session.playbackGeneration, 1);
    } finally {
      sessions.delete(source.id);
    }
  }
  assert.equal(resources.length, 2);
});

test('OPUS_PASSTHROUGH sends suitable files unchanged and leaves the rest to FFmpeg', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'opus-switch-'));
  t.after(() => {
    delete process.env.OPUS_PASSTHROUGH;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const suitable = path.join(directory, 'suitable.webm');
  const damaged = path.join(directory, 'damaged.webm');
  // Header, then Segment > Tracks > TrackEntry > CodecPrivate, then a cluster with one packet.
  const head = `${Buffer.from('OpusHead').toString('hex')}0102000080bb0000000000`;
  const content = `1a45dfa3801853806701ffffffffffffff1654ae6b98ae9663a293${head}1f43b67588a38681000080fc01`;
  fs.writeFileSync(suitable, Buffer.from(content, 'hex'));
  fs.writeFileSync(damaged, Buffer.from(content.slice(0, -2), 'hex'));

  const play = async (setting, filePath) => {
    if (setting === undefined) delete process.env.OPUS_PASSTHROUGH;
    else process.env.OPUS_PASSTHROUGH = setting;
    let played;
    sessions.set('switch', {
      guildId: 'switch',
      queue: [normalizeTrack({ id: 'switch00000', title: 'Song', filePath })],
      currentTrack: null,
      playbackGeneration: 0,
      lyricsGeneration: 0,
      lyricsEnabled: false,
      recentHistory: [],
      player: { play: (resource) => (played = resource) }
    });
    try {
      await playNext('switch');
      return played;
    } finally {
      sessions.delete('switch');
    }
  };

  for (const setting of [undefined, 'false']) {
    const played = await play(setting, suitable);
    assert.equal(played.filePath, suitable);
    assert.equal(played.options.inputType, voice.StreamType.WebmOpus);
  }
  const passed = await play('true', suitable);
  assert.equal(passed.options.inputType, voice.StreamType.Opus);
  assert.deepEqual(await passed.filePath.toArray(), [Buffer.from([0xfc, 1])]);
  assert.equal((await play('true', damaged)).filePath, damaged);
});
