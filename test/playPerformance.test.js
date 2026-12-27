const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

// Run the real play pipeline with only Discord voice, yt-dlp and the network replaced.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const override = (id, exports) => {
  const original = require(id);
  require.cache[require.resolve(id)].exports = { ...original, ...exports(original) };
};

class FakeMachine extends EventEmitter {
  constructor(status) {
    super();
    this.state = { status };
  }
  move(state) {
    const old = this.state;
    this.state = state;
    this.emit('stateChange', old, state);
    if (old.status !== state.status) this.emit(state.status);
  }
}

override('@discordjs/voice', () => ({
  joinVoiceChannel(joinConfig) {
    const connection = new FakeMachine('signalling');
    connection.joinConfig = joinConfig;
    connection.subscribe = () => {};
    connection.destroy = () => connection.move({ status: 'destroyed' });
    setTimeout(() => connection.move({ status: 'ready' }), 5);
    return connection;
  },
  createAudioPlayer() {
    const player = new FakeMachine('idle');
    player.play = (resource) => {
      player.move({ status: 'buffering', resource });
      setTimeout(() => {
        if (player.state.resource === resource) player.move({ status: 'playing', resource });
      }, 15);
    };
    player.stop = () => player.move({ status: 'idle' });
    return player;
  },
  createAudioResource: () => ({})
}));

const videos = {
  'first song': 'aaaaaaaaaaa',
  'second song': 'bbbbbbbbbbb',
  'third song': 'ccccccccccc',
  'cancelled song': 'ddddddddddd',
  'silent song': 'eeeeeeeeeee',
  'undownloadable song': 'fffffffffff'
};
override('../src/core/youtubeMetadata', (original) => ({
  fetchMetadataWithFallback: (input, options) =>
    original.fetchMetadataWithFallback(input, {
      ...options,
      cookiesAvailable: true,
      async fetcher(_input, { useCookies }) {
        await sleep(20);
        const query = input.replace(/^ytsearch\d+:/, '');
        if (!videos[query] || (query === 'first song' && !useCookies)) {
          throw new Error('HTTP Error 403: https://media.example/?signature=private');
        }
        return {
          id: query,
          title: videos[query],
          realTitle: query,
          url: `https://www.youtube.com/watch?v=${videos[query]}`,
          duration: 180
        };
      }
    })
}));
const { musicDir } = require('../src/core/musicIndex');
override('../src/services/downloadService', () => ({
  async downloadTrack({ id, onAttempt }) {
    await sleep(20);
    const failed = {
      useCookies: false,
      strategyKey: 'preferredAudio',
      success: false,
      durationMs: 20,
      classification: 'access-denied'
    };
    await onAttempt(failed);
    if (id === videos['undownloadable song']) {
      throw { code: 1, classification: 'access-denied', attemptHistory: [failed] };
    }
    const attempt = { ...failed, strategyKey: 'anyAudio', success: true, bytes: 5 };
    delete attempt.classification;
    await onAttempt(attempt);
    const filePath = path.join(musicDir, `${id}_song.webm`);
    fs.writeFileSync(filePath, 'audio');
    return { filePath, attemptHistory: [failed, attempt] };
  }
}));
override('../src/core/youtubeMusicMetadata', ({ YouTubeMusicResolver }) => ({
  YouTubeMusicResolver: class extends YouTubeMusicResolver {
    constructor(options) {
      let lookups = 0;
      super({
        ...options,
        minGapMs: 10,
        async createClient() {
          return {
            search: async () => ({ songs: { contents: [] } }),
            getInfo: async () => {
              if (++lookups === 1) throw new Error('offline');
              return { getUpNext: async () => ({ contents: [] }) };
            }
          };
        }
      });
    }
  }
}));
require('../src/services/playerUiService').startPlayerUi = async () => {};
require('../src/services/playerUiService').requestPlayerUpdate = async () => {};
global.fetch = async () => ({ ok: true, status: 200, json: async () => [] });

const { handlePlayRequest } = require('../src/services/playService');
const { handleMessage } = require('../src/commands/commandHandler');
const { sessions, clearIdleDisconnectTimer } = require('../src/core/sessionManager');
const { stopSession } = require('../src/services/sessionControlService');

const guilds = ['g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7'];
const client = {
  guilds: { cache: new Map(guilds.map((id) => [id, { voiceAdapterCreator: {} }])) }
};
function createMessage(guildId, content) {
  const replies = [];
  const record = (text) => {
    replies.push(text);
    return { edit: async (payload) => record(payload.content), delete: async () => {} };
  };
  return {
    replies,
    content,
    guild: { id: guildId },
    channel: { send: async () => {} },
    author: { id: `user-${guildId}`, username: 'User' },
    member: { voice: { channel: { id: `voice-${guildId}`, guild: { id: guildId } } } },
    reply: async (text) => record(text)
  };
}

async function capture(run) {
  const { log, warn, error } = console;
  const lines = [];
  console.log = (line) => lines.push(String(line));
  console.warn = console.error = () => {};
  try {
    const result = await run(lines);
    return { lines: lines.filter((line) => line.startsWith('[PERF]')), result };
  } finally {
    Object.assign(console, { log, warn, error });
  }
}
async function until(condition) {
  for (let i = 0; i < 200 && !condition(); i++) await sleep(10);
  assert.ok(condition(), 'timed out');
}
const stageOf = (line) => line.split(/\s+/)[1];
const find = (lines, stage) => lines.filter((line) => stageOf(line) === stage);
const number = (line, pattern) => Number(line.match(pattern)[1]);
const byRequest = (lines) => Object.groupBy(lines, (line) => line.match(/req-\w+/)[0]);

test.beforeEach(() => {
  process.env.PERF_LOGGING = 'true';
});
test.after(async () => {
  delete process.env.PERF_LOGGING;
  for (const session of sessions.values()) stopSession(session);
  await sleep(20);
  // Pending two-minute disconnect timers would keep the test process alive.
  for (const session of sessions.values()) clearIdleDisconnectTimer(session);
});

test('cache miss: every stage, retry and fallback is attributed to the request', async () => {
  const message = createMessage('g1', 'p first song');
  const { lines } = await capture(async (all) => {
    await handleMessage(client, message);
    await until(() => find(all, 'SUMMARY').length && find(all, 'lyrics').length);
  });
  assert.equal(Object.keys(byRequest(lines)).length, 1);
  assert.match(lines[0], /request_received .*origin=command/);
  for (const stage of [
    'request_validation',
    'voice_connect',
    'session_init',
    'voice_ready',
    'lexical_search',
    'discord_status',
    'music_search',
    'external_search',
    'metadata',
    'cache_lookup',
    'audio_ready',
    'music_enrichment',
    'music_client_init',
    'music_queue_wait',
    'music_api',
    'music_cache_write',
    'library_persist',
    'index_sync',
    'queue_insert',
    'queue_wait',
    'ffmpeg_init',
    'audio_resource_create',
    'player_playing',
    'lyrics_cache_lookup',
    'lyrics_queue_wait',
    'lyrics_api',
    'lyrics'
  ]) {
    assert.ok(find(lines, stage).length, `${stage} is missing`);
  }

  const metadata = find(lines, 'metadata_attempt');
  assert.match(metadata[0], /status=failed attempt=1 with_cookies=false error=access-denied/);
  assert.match(metadata[1], /status=ok attempt=2 with_cookies=true/);
  assert.match(find(lines, 'metadata')[0], /includes_search=true attempts=2/);
  assert.match(find(lines, 'download_attempt')[0], /status=failed .*error=access-denied/);
  assert.match(find(lines, 'download_attempt')[1], /status=ok .*strategy=anyAudio/);
  assert.match(find(lines, 'music_attempt')[0], /status=failed attempt=1/);
  assert.match(find(lines, 'music_attempt')[1], /status=ok attempt=2/);
  assert.match(
    find(lines, 'cache_lookup')[0],
    /cache=miss lookup=after-metadata|lookup=after-metadata cache=miss/
  );

  assert.ok(number(find(lines, 'metadata')[0], /([\d.]+) ms/) >= 38);
  const elapsed = lines
    .filter((l) => !['SUMMARY', 'CRITICAL_PATH'].includes(stageOf(l)))
    .map((l) => number(l, /elapsed=([\d.]+)ms/));
  assert.deepEqual(
    elapsed,
    [...elapsed].sort((a, b) => a - b)
  );
  const summary = find(lines, 'SUMMARY')[0];
  assert.match(
    summary,
    /outcome=playing cache_hit=false provider=youtube fallback=no-results external_requests=\d+ playback=immediate .*track=aaaaaaaaaaa/
  );
  assert.equal(
    number(summary, /total=([\d.]+)ms/) >=
      number(find(lines, 'player_playing')[0], /elapsed=([\d.]+)ms/),
    true
  );
  // Unlike the stages, the phases of the critical path add up to the total.
  const path = find(lines, 'CRITICAL_PATH')[0];
  const phases = [...path.matchAll(/ (\w+)=([\d.]+)ms/g)].map(([, name, ms]) => [name, Number(ms)]);
  assert.deepEqual(
    phases.map(([name]) => name),
    [
      'setup',
      'library_search',
      'music_search',
      'youtube_search',
      'audio',
      'music_metadata',
      'library_write',
      'playback_start'
    ]
  );
  const sum = phases.reduce((total, [, ms]) => total + ms, 0);
  assert.ok(Math.abs(sum - number(summary, /total=([\d.]+)ms/)) < 1);
  for (const stage of ['discord_status', 'lyrics_prepare', 'lyrics_api', 'lyrics'])
    assert.match(find(lines, stage)[0], /background=true/);
  assert.doesNotMatch(lines.join('\n'), /https?:|signature|private/);
});

test('cache hits skip the network stages for both URL and text requests', async () => {
  for (const query of [`https://youtu.be/${videos['first song']}`, 'first song']) {
    const session = sessions.get('g2');
    if (session) stopSession(session);
    const { lines } = await capture(async (all) => {
      await handlePlayRequest(client, createMessage('g2'), query);
      await until(() => find(all, 'SUMMARY').length);
    });
    assert.match(lines[0], /origin=autoplay/);
    for (const stage of ['metadata', 'audio_ready', 'music_enrichment', 'library_persist']) {
      assert.match(find(lines, stage)[0], /status=skipped reason=cache-hit/);
    }
    const lookup = query.startsWith('http') ? 'cache_lookup' : 'lexical_search';
    assert.match(find(lines, lookup)[0], /status=ok .*cache=hit/);
    assert.match(find(lines, 'SUMMARY')[0], /cache_hit=true external_requests=0 playback=immediate/);
  }
});

test('concurrent requests keep their own timeline, including one that waits in the queue', async () => {
  const { lines } = await capture(async (all) => {
    await Promise.all([
      handlePlayRequest(client, createMessage('g3'), 'second song'),
      handlePlayRequest(client, createMessage('g4'), 'third song'),
      handlePlayRequest(client, createMessage('g3'), `https://youtu.be/${videos['first song']}`)
    ]);
    await until(() => find(all, 'SUMMARY').length === 2);
    await sleep(60);
    sessions.get('g3').player.stop();
    await until(() => find(all, 'SUMMARY').length === 3);
  });
  const requests = Object.values(byRequest(lines));
  assert.equal(requests.length, 3);
  const tracks = requests.map((request) => {
    const ids = new Set(request.map((line) => line.match(/track=(\S+)/)?.[1]).filter(Boolean));
    assert.equal(ids.size, 1, 'a request must only mention its own track');
    assert.equal(find(request, 'SUMMARY').length, 1);
    return [...ids][0];
  });
  assert.deepEqual(tracks.sort(), ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc']);

  const queued = requests.find((request) => /playback=queued/.test(find(request, 'SUMMARY')[0]));
  assert.match(find(queued, 'queue_insert')[0], /playback=queued position=1/);
  const summary = find(queued, 'SUMMARY')[0];
  const wait = number(summary, / queue_wait=([\d.]+)ms/);
  assert.ok(wait >= 55);
  const total = number(summary, /total=([\d.]+)ms/);
  assert.ok(Math.abs(total - wait - number(summary, /without_queue_wait=([\d.]+)ms/)) < 0.2);
});

test('failed and cancelled requests report the durations they accumulated', async () => {
  const outside = createMessage('g5');
  outside.member.voice.channel = null;
  const invalid = await capture(() => handlePlayRequest(client, outside, 'first song'));
  assert.match(
    find(invalid.lines, 'request_validation')[0],
    /status=failed .*reason=no-voice-channel/
  );
  assert.match(find(invalid.lines, 'SUMMARY')[0], /outcome=failure cache_hit=unknown/);

  const missing = await capture(() =>
    handlePlayRequest(client, createMessage('g5'), 'nonexistent zzz')
  );
  assert.match(find(missing.lines, 'metadata')[0], /status=failed .*attempts=2/);
  assert.match(find(missing.lines, 'SUMMARY')[0], /outcome=failure .*reason=metadata-failed/);

  const broken = await capture(() =>
    handlePlayRequest(client, createMessage('g5'), 'undownloadable song')
  );
  assert.match(find(broken.lines, 'audio_ready')[0], /ms .*status=failed attempts=1/);
  assert.match(find(broken.lines, 'SUMMARY')[0], /outcome=failure .*reason=download-failed/);

  const cancelled = await capture(async (all) => {
    const request = handlePlayRequest(client, createMessage('g6'), 'cancelled song');
    await until(() => find(all, 'metadata').length);
    stopSession(sessions.get('g6'));
    await request;
  });
  assert.equal(find(cancelled.lines, 'player_playing').length, 0);
  assert.match(
    find(cancelled.lines, 'SUMMARY')[0],
    /outcome=cancelled .*reason=session-stopped-during/
  );
});

test('disabled logging prints nothing and leaves playback and replies unchanged', async () => {
  // Lyrics of requests traced earlier could still be loading.
  for (const session of sessions.values()) stopSession(session);
  await sleep(20);
  process.env.PERF_LOGGING = 'false';
  const message = createMessage('g7', 'p silent song');
  const { lines } = await capture(async () => {
    await handleMessage(client, message);
    await until(() => sessions.get('g7')?.player.state.status === 'playing');
  });
  // Lyrics of tracks downloaded by the tests above may still be on their way to the library.
  const own = lines.filter(
    (line) => !stageOf(line).startsWith('lyrics') || line.includes(videos['silent song'])
  );
  assert.deepEqual(own, []);
  assert.deepEqual(message.replies, ['Finding the track…', 'Preparing the track…']);
  assert.equal(sessions.get('g7').currentTrack.id, videos['silent song']);
  assert.equal(sessions.get('g7').player.listenerCount('stateChange'), 0);
  assert.equal(sessions.get('g7').connection.listenerCount('stateChange'), 0);
});
