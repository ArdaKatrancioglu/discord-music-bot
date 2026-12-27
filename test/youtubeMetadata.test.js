const test = require('node:test');
const assert = require('node:assert/strict');
const {
  classifyYouTubeUrl,
  extractYouTubeVideoId,
  fetchMetadataWithFallback,
  readMetadataResult
} = require('../src/core/youtubeMetadata');

test('metadata falls back from cookieless to cookies and records both attempts', async () => {
  const modes = [];
  const attempts = [];
  const expected = { realId: 'video-id' };

  const result = await fetchMetadataWithFallback('ytsearch1:test song', {
    cookiesAvailable: true,
    fetcher: async (_input, { useCookies }) => {
      modes.push(useCookies);
      if (!useCookies) throw new Error('Sign in to confirm');
      return expected;
    },
    onAttempt: (attempt) => attempts.push(attempt)
  });

  assert.deepEqual(modes, [false, true]);
  assert.equal(result.metadata, expected);
  assert.equal(result.usedCookieFallback, true);
  assert.deepEqual(
    attempts.map(({ useCookies, success }) => [useCookies, success]),
    [
      [false, false],
      [true, true]
    ]
  );
});

test('metadata never attempts cookies when cookies.txt is unavailable', async () => {
  const modes = [];

  await assert.rejects(
    fetchMetadataWithFallback('ytsearch1:test song', {
      cookiesAvailable: false,
      fetcher: async (_input, { useCookies }) => {
        modes.push(useCookies);
        throw new Error('network failed');
      }
    }),
    /network failed/
  );

  assert.deepEqual(modes, [false]);
});

test('extractYouTubeVideoId supports common YouTube URL formats', () => {
  const id = 'D9G1VOjN_84';
  assert.equal(extractYouTubeVideoId(`https://www.youtube.com/watch?v=${id}&list=abc`), id);
  assert.equal(extractYouTubeVideoId(`https://youtu.be/${id}?si=abc`), id);
  assert.equal(extractYouTubeVideoId(`www.youtube.com/shorts/${id}`), id);
  assert.equal(extractYouTubeVideoId(`https://music.youtube.com/watch?v=${id}`), id);
  assert.equal(extractYouTubeVideoId('https://example.com/watch?v=D9G1VOjN_84'), null);
  assert.equal(extractYouTubeVideoId('not a URL'), null);
});

test('readMetadataResult reads the first video and reports an empty answer', () => {
  assert.equal(readMetadataResult('{"id":"video-one"}\n{"id":"video-two"}\n').id, 'video-one');
  assert.throws(() => readMetadataResult('\n'), /no video/);
});

test('classifyYouTubeUrl decides only what the link itself shows', () => {
  const id = 'D9G1VOjN_84';
  const list = 'PLabcdefghijklmnop';
  const cases = {
    video: [
      `https://www.youtube.com/watch?v=${id}`,
      `https://www.youtube.com/watch?v=${id}&t=42s&index=3`,
      `https://music.youtube.com/watch?v=${id}&si=abc`,
      `m.youtube.com/watch?v=${id}`,
      `https://youtu.be/${id}?si=abc`,
      `https://youtube.com/shorts/${id}`,
      `https://www.youtube.com/live/${id}`
    ],
    playlist: [
      `https://www.youtube.com/playlist?list=${list}&si=x`,
      'https://music.youtube.com/playlist?list=OLAK5uy_abcdefghijklmnop'
    ],
    null: [
      `https://www.youtube.com/watch?v=${id}&list=${list}`,
      `https://www.youtube.com/watch?v=${id}&list=RD${id}`,
      `https://youtu.be/${id}?list=${list}`,
      `https://www.youtube.com/playlist?v=${id}&list=${list}`,
      'https://www.youtube.com/playlist?list=WL',
      `https://www.youtube.com/playlist?list=RD${id}`,
      `https://www.youtube.com/embed/videoseries?list=${list}`,
      `https://www.youtube.com/@channel?v=${id}`,
      'https://www.youtube.com/@channel/videos',
      'https://www.youtube.com/watch?v=short',
      `https://example.com/watch?v=${id}`,
      `https://notyoutube.com/watch?v=${id}`,
      'a song about youtube.com',
      '',
      null
    ]
  };
  for (const [expected, urls] of Object.entries(cases)) {
    for (const url of urls) assert.equal(String(classifyYouTubeUrl(url)), expected, String(url));
  }
});
