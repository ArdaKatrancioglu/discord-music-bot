// Optional check against the real LRCLIB API. Not part of npm test, and writes nothing.
//   npm run check:lyrics-live -- [--limit 10] [--id VIDEO_ID]
// Uses strict records of the annotated library, evenly spread, one request at a time.
const { records, toTrack } = require('./lib/lyricsRegression');
const { analyzeTrackIdentity, createArtistDirectory } = require('../src/core/trackIdentity');
const { buildSearchQueries, isSynced, selectBestResult } = require('../src/core/lyricsMatching');

const PAUSE_MS = 500;

async function search({ query, title, artist, album }) {
  const url = new URL('https://lrclib.net/api/search');
  if (query) url.searchParams.set('q', query);
  else url.searchParams.set('track_name', title);
  if (artist) url.searchParams.set('artist_name', artist);
  if (album) url.searchParams.set('album_name', album);
  const response = await fetch(url, {
    signal: AbortSignal.timeout(8000),
    headers: {
      'User-Agent': 'discordmusicbot/1.0.0 (Discord music bot; LRCLIB lyrics integration)'
    }
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function main(argv) {
  const value = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const limit = Number(value('--limit') || 10);
  const directory = createArtistDirectory(
    records.flatMap((record) => toTrack(record).artists || [])
  );
  const strict = records.filter((record) => record.annotation.strict);
  const chosen = value('--id')
    ? records.filter((record) => record.id === value('--id'))
    : strict.filter((_, index) => index % Math.ceil(strict.length / limit) === 0);
  const totals = { synced: 0, plain: 0, none: 0, error: 0, requests: 0 };
  for (const record of chosen) {
    const { identity, alternatives } = analyzeTrackIdentity(toTrack(record), directory);
    let match = null;
    let used = 0;
    let outcome;
    try {
      for (const { label, ...query } of buildSearchQueries(identity, alternatives)) {
        used++;
        const found = selectBestResult(await search(query), identity, alternatives);
        await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
        if (found && (!match || isSynced(found))) match = { ...found, label };
        if (isSynced(match)) break;
      }
      outcome = isSynced(match) ? 'synced' : match ? 'plain' : 'none';
    } catch (error) {
      outcome = 'error';
      console.log(`  ${error.message}`);
    }
    totals[outcome]++;
    totals.requests += used;
    console.log(
      `${outcome.padEnd(6)} ${used} request(s)  ${identity.artist} | ${identity.title} (${identity.duration}s)` +
        (match
          ? `  ->  ${match.artistName} | ${match.trackName} (${match.duration}s, ${match.label})`
          : '')
    );
  }
  console.log(JSON.stringify(totals));
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
