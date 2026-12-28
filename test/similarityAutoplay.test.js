const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// YouTube discovery, which autoplay falls back to.
let searched = 0;
const autoplayService = require.resolve('../src/services/autoplayService');
require(autoplayService);
require.cache[autoplayService].exports = {
  async findAutoplayCandidate() {
    searched++;
    return { selected: { track: { webpage_url: 'https://youtu.be/found', title: 'Found' } } };
  }
};
const { fitLibrary } = require('../scripts/clusters');
const { MODEL, readSimilarityConfig } = require('../src/core/similarityConfig');
const { ClusterRepository } = require('../src/database/clusterRepository');
const { normalizeVector } = require('../src/core/embeddings');
const { addTrackToCache, getTrackKey, musicDir } = require('../src/core/musicIndex');
const { getDatabase } = require('../src/database/store');
const { EmbeddingRepository } = require('../src/database/embeddingRepository');
const { findNextAutoplayTrack } = require('../src/services/autoplayRuntimeService');

const embeddings = new EmbeddingRepository(getDatabase(), MODEL);
const id = (n) => `similar${String(n).padStart(4, '0')}`;
const tracks = Array.from({ length: 12 }, (_, n) => {
  const filePath = path.join(musicDir, `${id(n)}_song.webm`);
  fs.writeFileSync(filePath, 'audio');
  const url = `https://www.youtube.com/watch?v=${id(n)}`;
  return addTrackToCache({
    id: id(n),
    title: id(n),
    titleSan: id(n),
    url,
    filePath,
    duration: 200
  });
});
const session = (extra) => ({ autoplay: true, queue: [], recentHistory: [], ...extra });

test.beforeEach((t) => {
  searched = 0;
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
});

test('without embeddings autoplay searches as before', async () => {
  const next = await findNextAutoplayTrack(session({ currentTrack: tracks[0] }));
  assert.equal(next.url, 'https://youtu.be/found');
  assert.equal(searched, 1);
});

test('autoplay follows the graph and leaves out played and queued songs', async () => {
  // Neighboring numbers sound alike.
  tracks.forEach((track, n) =>
    embeddings.save(
      getTrackKey(track),
      normalizeVector(
        Array.from({ length: MODEL.dimensions }, (_, i) => 1 + 0.9 * Math.sin(i * (1 + n / 5000)))
      ),
      { sha256: 'x', size: 5, mtimeMs: 1 }
    )
  );
  embeddings.syncGraph(15);
  const playedTracks = [tracks[0], tracks[1], tracks[2]];
  for (let i = 0; i < 30; i++) {
    const next = await findNextAutoplayTrack(
      session({ currentTrack: tracks[0], playedTracks, loopQueue: [tracks[3]] })
    );
    assert.equal(next.source, 'similarity');
    const n = tracks.findIndex((track) => next.url.endsWith(track.id));
    assert.ok(n > 3, `chose ${n}`);
  }
  assert.equal(searched, 0);
});

test('the log shows the clusters, and unreadable clusters do not stop autoplay', async (t) => {
  const current = session({ currentTrack: tracks[0] });
  const lines = () => console.log.mock.calls.map((call) => call.arguments.join(' ')).join('\n');
  await findNextAutoplayTrack(current);
  assert.match(
    lines(),
    /"reference_cluster":null,"selected_cluster":null,"cluster_bonus_applied":false/
  );
  fitLibrary(getDatabase(), { ...readSimilarityConfig({}), clusterCount: 1 });
  await findNextAutoplayTrack(current);
  assert.match(lines(), /"reference_cluster":0,"selected_cluster":0,"cluster_bonus_applied":true/);
  t.mock.method(ClusterRepository.prototype, 'assignments', () => {
    throw new Error('database disk image is malformed');
  });
  assert.equal((await findNextAutoplayTrack(current)).source, 'similarity');
  assert.equal(searched, 0);
});

test('a failure or the off switch falls back to the search', async (t) => {
  const current = session({ currentTrack: tracks[0] });
  t.mock.method(EmbeddingRepository.prototype, 'neighbors', () => {
    throw new Error('database disk image is malformed');
  });
  assert.equal((await findNextAutoplayTrack(current)).url, 'https://youtu.be/found');
  t.mock.restoreAll();
  t.mock.method(console, 'log', () => {});
  process.env.MUSIC_SIMILARITY = 'false';
  t.after(() => delete process.env.MUSIC_SIMILARITY);
  assert.equal((await findNextAutoplayTrack(current)).url, 'https://youtu.be/found');
  assert.equal(searched, 2);
});

test('songs whose files are gone are not chosen', async () => {
  for (const track of tracks.slice(1)) fs.rmSync(track.filePath);
  const next = await findNextAutoplayTrack(session({ currentTrack: tracks[0] }));
  assert.equal(next.url, 'https://youtu.be/found');
});
