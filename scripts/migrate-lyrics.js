const { importLyrics } = require('../src/database/lyricsImport');
const { argumentsFor } = require('./migrate-sqlite');

if (require.main === module) {
  try {
    const { issues, ...report } = importLyrics(argumentsFor(process.argv.slice(2)));
    console.log('[Lyrics]', report);
    for (const issue of issues) console.warn('[Lyrics] Note:', issue);
    console.log(
      report.dryRun
        ? '[Lyrics] Dry run verified on a temporary copy. The library was not changed.'
        : '[Lyrics] Migration verified. The TTML files were not changed and are no longer used.'
    );
  } catch (error) {
    console.error('[Lyrics] Migration failed, no lyrics were imported:', error.message);
    process.exitCode = 1;
  }
}
