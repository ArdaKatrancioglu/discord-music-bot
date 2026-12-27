const { spawn } = require('child_process');
const { ytDlpPath } = require('../core/binaries');
const { getPlaylistTracks } = require('../core/playlist_scraper');
const { startPlaylistFeeder } = require('../core/playlist_feeder');
const { ensureSession } = require('../core/sessionManager');
const { notify } = require('./statusMessageService');

async function detectIfPlaylist(url) {
  return new Promise((resolve, reject) => {
    const args = ['--flat-playlist', '--print', '%(id)s', url];

    const proc = spawn(ytDlpPath, args);

    let out = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d) => (out += d));

    proc.on('close', (code) => {
      if (code !== 0) return resolve(false);

      const lines = out.trim().split(/\r?\n/).filter(Boolean);

      if (lines.length > 1) resolve(true);
      else resolve(false);
    });

    proc.on('error', reject);
  });
}

async function handlePlaylist(client, message, url) {
  const vc = message.member?.voice?.channel;
  if (!vc) return message.reply('Join a voice channel first.');

  const guildId = vc.guild.id;
  const channelId = vc.id;

  const guild = client.guilds.cache.get(guildId);
  const session = ensureSession(guildId, channelId, guild.voiceAdapterCreator);
  session.lastChannel = message.channel;

  notify(message, 'Loading playlist…');

  let list;
  try {
    list = await getPlaylistTracks(url);
  } catch (e) {
    console.error(e);
    return message.reply('Couldn’t load this playlist. Try another link.');
  }

  if (!list.length) return message.reply('This playlist is empty.');

  notify(message, `Playlist ready · ${list.length} tracks`);

  const pushFn = async (track) => {
    const query = track.url;

    try {
      message.content = `!play ${query}`;
      client.emit('messageCreate', message);
    } catch (err) {
      console.error('Error on adding to queue:', err);
    }
  };

  startPlaylistFeeder(guildId, message.channel, list, pushFn, 30000);
}

module.exports = {
  detectIfPlaylist,
  handlePlaylist
};
