const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tokenize, fuzzyScorers } = require('../src/core/searchText');
const { matchesQuery } = require('../src/services/musicCatalogService');
const { YouTubeMusicResolver } = require('../src/core/youtubeMusicMetadata');
const { StatusMessage } = require('../src/services/statusMessage');
const { isOpusWebm } = require('../src/core/audioFile');

test('catalog results must cover the query and match the requested version', async () => {
  const { tokenRatio } = await fuzzyScorers();
  const matches = (query, title, artist) =>
    matchesQuery(tokenize(query), { title, artist }, tokenRatio);
  assert.ok(matches('do i wanna know arctic monkeys', 'Do I Wanna Know?', 'Arctic Monkeys'));
  assert.ok(matches('Do I Wanna Know (Official Video)', 'Do I Wanna Know?', 'Arctic Monkeys'));
  assert.ok(matches('arctic monkys do i wana know', 'Do I Wanna Know?', 'Arctic Monkeys'));
  assert.ok(matches('hello live adele', 'Hello (Live)', 'Adele'));
  assert.ok(!matches('hello adele', 'Hello (Live)', 'Adele'));
  assert.ok(!matches('hello adele', 'Hello (Karaoke Version)', 'Adele'));
  assert.ok(!matches('hello adele remix', 'Hello', 'Adele'));
  assert.ok(!matches('how to change a car tire', 'How to Change a Tire', 'Satellite Friend'));
  assert.ok(!matches('official music video', 'Something', 'Someone'));
});

test('searches bypass queued enrichment, reuse one client and time out', async () => {
  let clients = 0;
  const calls = [];
  const never = new Promise(() => {});
  const resolver = new YouTubeMusicResolver({
    minGapMs: 0,
    createClient: async () => {
      clients++;
      return {
        getInfo: () => (calls.push('info'), never),
        search: async (query) => (calls.push(query), query === 'hang' ? never : { songs: null })
      };
    }
  });
  resolver.resolve({ id: 'aaaaaaaaaaa' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(await resolver.search('quick'), []);
  await assert.rejects(resolver.search('hang', { timeoutMs: 20 }), /timed out/);
  assert.deepEqual(calls, ['info', 'quick', 'hang']);
  assert.equal(clients, 1);
});

test('status updates stay ordered, collapse, and always deliver the final result', async () => {
  const log = [];
  let releaseFirst;
  const message = {
    reply: async (content) => {
      log.push(`reply ${content}`);
      await new Promise((resolve) => (releaseFirst = resolve));
      return {
        edit: async ({ content: text }) => {
          log.push(`edit ${text}`);
          throw new Error('Unknown Message');
        },
        delete: async () => log.push('delete')
      };
    }
  };
  const status = new StatusMessage(message);
  status.show('one');
  status.show('two');
  status.show('three');
  status.close('failed');
  status.show('stale');
  releaseFirst();
  await new Promise((resolve) => setTimeout(resolve, 5));
  releaseFirst();
  const { warn } = console;
  console.warn = () => {};
  await status.settled();
  console.warn = warn;
  assert.deepEqual(log, ['reply one', 'edit failed', 'reply failed']);
});

test('only audio-only Opus WebM files skip FFmpeg', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'audio-file-'));
  const write = (name, content) => {
    const file = path.join(directory, name);
    fs.writeFileSync(file, content);
    return file;
  };
  try {
    assert.ok(isOpusWebm(write('a.webm', 'header A_OPUS data V_ noise')));
    assert.ok(!isOpusWebm(write('video.webm', 'V_VP9 A_OPUS')));
    assert.ok(!isOpusWebm(write('vorbis.webm', 'A_VORBIS')));
    assert.ok(!isOpusWebm(write('a.mp4', 'A_OPUS')));
    assert.ok(!isOpusWebm(path.join(directory, 'missing.webm')));
  } finally {
    fs.rmSync(directory, { recursive: true });
  }
});
