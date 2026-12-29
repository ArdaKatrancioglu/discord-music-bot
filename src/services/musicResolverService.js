// The bot's one YouTube Music resolver. Playback and downloads share it, so that they also share
// the gap between its requests and the pause after a refusal.
const { getDatabase } = require('../database/store');
const { MusicMetadataRepository } = require('../database/musicMetadataRepository');
const { YouTubeMusicResolver } = require('../core/youtubeMusicMetadata');

let resolver = null;

function getMusicResolver() {
  resolver ||= new YouTubeMusicResolver({ cache: new MusicMetadataRepository(getDatabase()) });
  return resolver;
}

module.exports = { getMusicResolver };
