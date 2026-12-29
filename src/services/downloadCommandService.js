// Discord-side handling of the `download` command: the direct form and the interactive prompt
// with its per-user follow-up session.
//
// Sessions are keyed by guild, channel and user, so simultaneous sessions never interfere. A
// follow-up message is consumed here — before the command router sees it — so a song name can
// never accidentally trigger a playback command.
const { EmbedBuilder } = require('discord.js');
const { config } = require('../core/downloadConfig');
const { prepareDownload } = require('./musicDownloadService');

const sessions = new Map();

function sessionKey(message) {
  const guildId = message.guild?.id || 'dm';
  return `${guildId}|${message.channel?.id || message.author.id}|${message.author.id}`;
}

function promptEmbed() {
  return new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle('Music Download')
    .setDescription('Enter a song name or URL to download.')
    .setFooter({ text: 'Type `cancel` to cancel.' });
}

function clearSession(key) {
  const session = sessions.get(key);
  if (!session) return null;
  sessions.delete(key);
  clearTimeout(session.timer);
  return session;
}

function notify(message, text) {
  // Fire and forget: a cancelled or timed out session must never throw into the gateway.
  message
    .edit?.({ embeds: [new EmbedBuilder().setColor(0x747f8d).setDescription(text)] })
    .catch((error) => console.warn('[Download] Could not update the prompt:', error.message));
}

// `download` on its own: ask for a song name or URL and wait for the reply.
function startDownloadSession(message) {
  const key = sessionKey(message);
  // Starting over replaces any pending prompt for the same user.
  clearSession(key);

  return message.reply({ embeds: [promptEmbed()] }).then((prompt) => {
    const timer = setTimeout(() => {
      const current = sessions.get(key);
      if (current && current.prompt === prompt) {
        sessions.delete(key);
        notify(prompt, 'Download session timed out.');
      }
    }, config.sessionTimeoutSeconds * 1000);
    timer.unref?.();
    sessions.set(key, { prompt, timer });
    return prompt;
  });
}

// Returns true when the message was consumed as a download follow-up. Called before the command
// router so playback commands cannot be triggered by a song name.
async function tryHandleDownloadFollowUp(message) {
  if (message.author?.bot) return false;
  const key = sessionKey(message);
  const session = clearSession(key);
  if (!session) return false;

  const content = String(message.content || '').trim();
  if (!content) return true; // An empty message still belongs to the session; ignore it.
  if (content.toLowerCase() === 'cancel') {
    notify(session.prompt, 'Download cancelled.');
    return true;
  }
  await prepareDownload({ message, query: content, receivedAt: Date.now() });
  return true;
}

module.exports = {
  sessions,
  startDownloadSession,
  tryHandleDownloadFollowUp,
  clearSession,
  sessionKey
};
