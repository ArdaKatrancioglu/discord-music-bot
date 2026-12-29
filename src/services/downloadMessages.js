// What the download feature shows in Discord: one message per request, from progress to result.
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } = require('discord.js');
const { config } = require('../core/downloadConfig');
const { escapeMarkdown } = require('../utils/discordText');
const { cleanText, getTrackTitle } = require('../utils/titleUtils');

const DEFAULT_COLOR = 0x5865f2;
const PARTIAL_COLOR = 0xfaa61a;
const FAILURE_COLOR = 0xed4245;
const NEUTRAL_COLOR = 0x747f8d;
const CANCEL_PREFIX = 'download:cancel:';
const BAR_LENGTH = 16;
const MAX_TITLE_LENGTH = 200;

const SOURCES = { local: 'Local Library', acquired: 'Newly Acquired', mixed: 'Mixed' };

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  return `${(value / 1024 ** 3).toFixed(2)} GB`;
}

function formatLifetime(seconds) {
  if (seconds % 60) return `${seconds} seconds`;
  const minutes = seconds / 60;
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

function shortTitle(value) {
  const characters = [...cleanText(value)];
  if (characters.length <= MAX_TITLE_LENGTH) return escapeMarkdown(characters.join(''));
  return `${escapeMarkdown(characters.slice(0, MAX_TITLE_LENGTH).join(''))}…`;
}

const embedOf = (color, title, description) => {
  const embed = new EmbedBuilder().setColor(color).setDescription(description);
  return title ? embed.setTitle(title) : embed;
};

function statusMessage(text) {
  return { embeds: [embedOf(DEFAULT_COLOR, 'Preparing your download...', text)], components: [] };
}

function failureMessage(text) {
  return { embeds: [embedOf(FAILURE_COLOR, 'Download failed', text)], components: [] };
}

function noticeMessage(text) {
  return { embeds: [embedOf(NEUTRAL_COLOR, null, text)], components: [] };
}

function progressBar(done, total) {
  const filled = total ? Math.floor((done / total) * BAR_LENGTH) : 0;
  return '█'.repeat(filled) + '░'.repeat(BAR_LENGTH - filled);
}

function progressMessage({ jobId, playlistTitle, total, local, acquired, failed, archiving }) {
  const done = local + acquired + failed;
  const lines = [
    ...(playlistTitle ? [`Playlist: ${shortTitle(playlistTitle)}`, ''] : []),
    `Progress: ${done} / ${total} tracks`,
    progressBar(done, total),
    '',
    `Local library: ${local}`,
    `Newly acquired: ${acquired}`,
    ...(failed ? [`Failed: ${failed}`] : []),
    archiving ? 'Creating the ZIP archive…' : `Remaining: ${total - done}`
  ];
  const cancel = new ButtonBuilder()
    .setCustomId(`${CANCEL_PREFIX}${jobId}`)
    .setLabel('Cancel')
    .setStyle(ButtonStyle.Secondary);
  return {
    ...statusMessage(lines.join('\n')),
    components: [new ActionRowBuilder().addComponents(cancel)]
  };
}

// `tracks` are the ones inside the archive.
function successMessage({
  tracks,
  playlistTitle,
  source,
  failed = 0,
  archiveSize,
  fileName,
  downloadUrl
}) {
  const lines = [];
  if (tracks.length === 1) {
    lines.push(`**${shortTitle(getTrackTitle(tracks[0]))}**`);
    const artist = cleanText(tracks[0].artist);
    if (artist) lines.push(`*${shortTitle(artist)}*`);
  }
  if (playlistTitle) lines.push(`Playlist: ${shortTitle(playlistTitle)}`);
  if (failed)
    lines.push(
      `⚠️ Partial result: ${failed} of ${tracks.length + failed} tracks could not be included.`
    );

  const embed = new EmbedBuilder()
    .setColor(failed ? PARTIAL_COLOR : DEFAULT_COLOR)
    .setTitle('Download ready')
    .addFields(
      { name: 'Source', value: SOURCES[source], inline: true },
      { name: 'Tracks', value: String(tracks.length), inline: true },
      ...(failed ? [{ name: 'Failed', value: String(failed), inline: true }] : []),
      { name: 'Size', value: formatBytes(archiveSize), inline: true },
      { name: 'Filename', value: escapeMarkdown(fileName) },
      { name: 'Link expires', value: formatLifetime(config.tokenTtlSeconds) }
    );
  if (lines.length) embed.setDescription(lines.join('\n'));
  const artwork = tracks.map((track) => track.artworkUrl || track.thumbnail).find(isWebUrl);
  if (artwork) embed.setThumbnail(artwork);

  const button = new ButtonBuilder()
    .setStyle(ButtonStyle.Link)
    .setLabel('Download ZIP')
    .setURL(downloadUrl);
  return { embeds: [embed], components: [new ActionRowBuilder().addComponents(button)] };
}

function isWebUrl(value) {
  return typeof value === 'string' && /^https?:\/\//.test(value) && URL.canParse(value);
}

// Edits one message, in order and at most once per interval. What became outdated in between is
// never sent.
class ProgressMessage {
  constructor(message, { intervalMs = config.progressIntervalMs } = {}) {
    this.message = message;
    this.intervalMs = intervalMs;
    this.lastEdit = Date.now();
    this.next = null;
    this.timer = null;
    this.editing = null;
    this.finished = false;
  }

  show(payload) {
    if (this.finished) return;
    this.next = payload;
    if (this.timer || this.editing) return;
    const wait = this.lastEdit + this.intervalMs - Date.now();
    this.timer = setTimeout(() => this.flush(), Math.max(0, wait));
  }

  flush() {
    this.timer = null;
    const payload = this.next;
    this.next = null;
    this.lastEdit = Date.now();
    this.editing = this.message
      .edit(payload)
      .catch((error) => console.warn('[Download] Could not update the status:', error.message))
      .then(() => {
        this.editing = null;
        if (this.next) this.show(this.next);
      });
  }

  // Sends the last state. Rejects when Discord did not accept it.
  async finish(payload) {
    this.finished = true;
    clearTimeout(this.timer);
    this.next = null;
    await this.editing;
    await this.message.edit(payload);
  }
}

module.exports = {
  CANCEL_PREFIX,
  ProgressMessage,
  failureMessage,
  formatBytes,
  noticeMessage,
  progressMessage,
  statusMessage,
  successMessage
};
