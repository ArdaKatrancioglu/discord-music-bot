// Compares YouTube Music search with regular YouTube search for songs of the annotated library.
//   npm run compare:search                     offline selection check, no requests
//   npm run compare:search -- --live [--limit 12] [--out report.json]
// The live mode uses the bot's own search code, one paced request at a time, and stops as soon
// as YouTube refuses. Run it where the bot runs: a block affects every program on that address.
const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const { compareOffline, sameRecording, songsAndQueries } = require('./lib/searchComparison');

const PAUSE_MS = 4000;
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? null;

async function compareLive(limit) {
  const { YouTubeMusicResolver } = require('../src/core/youtubeMusicMetadata');
  const { fetchMetadata } = require('../src/core/youtubeMetadata');
  const { parseTrackIdentity } = require('../src/core/trackIdentity');
  const { items, directory } = songsAndQueries();
  const chosen = items.filter((_, index) => index % Math.ceil(items.length / limit) === 0);
  const resolver = new YouTubeMusicResolver();
  const rows = [];
  let stopped = null;
  for (const { identity, record } of chosen) {
    const query = `${identity.artist} ${identity.title}`.trim();
    const row = { id: record.id, query };
    let started = performance.now();
    const music = await resolver.search(query);
    row.music = {
      ms: Math.round(performance.now() - started),
      selected: music.track && `${music.track.artist} | ${music.track.title}`,
      correct: Boolean(music.track && sameRecording(music.track, identity)),
      fallback: music.reason,
      missing: music.missing
    };
    if (resolver.unavailable()) {
      stopped = resolver.unavailable();
      break;
    }
    await wait(PAUSE_MS);
    started = performance.now();
    try {
      const found = await fetchMetadata(`ytsearch1:${query}`, { useCookies: false });
      const read = parseTrackIdentity({ title: found.realTitle, artist: found.artist }, directory);
      row.youtube = {
        ms: Math.round(performance.now() - started),
        selected: found.realTitle,
        correct: sameRecording(read, identity)
      };
    } catch (error) {
      row.youtube = { error: error.message.split('\n')[0] };
    }
    rows.push(row);
    console.log(JSON.stringify(row));
    await wait(PAUSE_MS);
  }
  const share = (test) => `${rows.filter(test).length}/${rows.length}`;
  return {
    summary: {
      queries: rows.length,
      stopped,
      youtubeMusicSelected: share((row) => row.music.selected),
      youtubeMusicCorrect: share((row) => row.music.correct),
      completeMetadata: share((row) => row.music.missing?.length === 0),
      fallbacks: share((row) => row.music.fallback),
      youtubeCorrect: share((row) => row.youtube.correct),
      medianMusicMs: median(rows.map((row) => row.music.ms)),
      medianYoutubeMs: median(rows.map((row) => row.youtube.ms).filter(Boolean))
    },
    rows
  };
}

async function main(argv) {
  const value = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const live = argv.includes('--live');
  const result = live ? await compareLive(Number(value('--limit') || 12)) : await compareOffline();
  if (live) console.log(JSON.stringify(result.summary, null, 2));
  else {
    console.log(`Simulated catalogue of ${result.songs} library songs`);
    console.table(result.report);
    for (const mistake of result.mistakes) console.log(JSON.stringify(mistake));
  }
  if (value('--out')) {
    fs.mkdirSync(path.dirname(path.resolve(value('--out'))), { recursive: true });
    fs.writeFileSync(value('--out'), `${JSON.stringify(result, null, 1)}\n`);
  }
  if (result.summary?.stopped) process.exitCode = 1;
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
