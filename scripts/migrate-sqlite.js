const path = require('path');
const { importLegacyData } = require('../src/database/legacyImport');
const { resolveIndexPath } = require('../src/core/libraryPaths');

function argumentsFor(argv) {
  const options = { dryRun: false, indexPath: resolveIndexPath() };
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === '--dry-run') options.dryRun = true;
    else if (argv[index] === '--index' && argv[index + 1])
      options.indexPath = path.resolve(argv[++index]);
    else throw new Error(`Unknown or incomplete option: ${argv[index]}`);
  }
  return options;
}

if (require.main === module) {
  try {
    const { issues, ...report } = importLegacyData(argumentsFor(process.argv.slice(2)));
    console.log('[SQLite]', report);
    for (const issue of issues) console.warn('[SQLite] Note:', issue);
    console.log(
      report.dryRun
        ? '[SQLite] Dry run verified. Nothing was written.'
        : '[SQLite] Migration verified. The JSON files were not changed and are no longer used.'
    );
  } catch (error) {
    console.error('[SQLite] Migration failed, nothing was imported:', error.message);
    process.exitCode = 1;
  }
}

module.exports = { argumentsFor };
