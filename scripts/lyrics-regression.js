// Offline regression of the lyrics identity parser against the annotated library export.
//   node scripts/lyrics-regression.js [--out report.json] [--parser file] [--title-only] [--failures]
// --title-only hides the structured metadata, which measures the title parser on every record.
const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const { evaluate, records, toTrack } = require('./lib/lyricsRegression');

function main(argv) {
  const value = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const { parseTrackIdentity, createArtistDirectory } = require(
    path.resolve(value('--parser') || path.join(__dirname, '../src/core/trackIdentity.js'))
  );
  // The same source the bot uses: artist names stored in the library, never expected values.
  const directory = createArtistDirectory?.(
    records.flatMap((record) => toTrack(record).artists || [])
  );
  const titleOnly = argv.includes('--title-only');
  const parse = (track) => {
    if (titleOnly) {
      const { id, videoTitle, duration, url } = track;
      track = { id, title: videoTitle, artist: null, album: null, videoTitle, duration, url };
    }
    return parseTrackIdentity(track, directory);
  };
  const tracks = records.map(toTrack);
  tracks.forEach((track) => parse(track));
  const started = performance.now();
  for (let round = 0; round < 20; round++) tracks.forEach((track) => parse(track));
  const microseconds = ((performance.now() - started) * 1000) / (20 * tracks.length);

  const { summary, results } = evaluate(parse);
  summary.mode = titleOnly ? 'title-only' : 'library';
  summary.microsecondsPerParse = Number(microseconds.toFixed(1));
  const out = value('--out');
  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, `${JSON.stringify({ summary, results }, null, 1)}\n`);
  }
  console.log(JSON.stringify(summary, null, 1));
  if (argv.includes('--failures'))
    for (const result of results.filter((item) => item.status === 'fail'))
      console.log(
        `${result.id} [${result.failure}] ${result.videoTitle}\n    raw  ${result.input.title} | ${result.input.artist}` +
          `\n    want ${result.expected.title} | ${result.expected.artist}` +
          `\n    got  ${result.actual.title} | ${result.actual.artist}`
      );
}

main(process.argv.slice(2));
