// Discord-side handling of the `download` command: the direct form and the interactive prompt
// with its per-user follow-up session.
//
// Sessions are keyed by guild, channel and user, so simultaneous sessions never interfere. A
// follow-up message is consumed here — before the command router sees it — so a song name can
// never accidentally trigger a playback command.
const { EmbedBuilder } = require('discord.js');
const { config } = require('../core/downloadConfig');
const { startDownload } = require('./musicDownloadService');

const sessions = new Map();

// What follows the command, '' for the bare command, or null for any other message.
function parseDownloadCommand(content) {
  const match = /^!?download(?:\s+([\s\S]*))?$/.exec(content);
  return match ? (match[1] || '').trim() : null;
}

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
  if (!sessions.has(key)) return false;
  const content = String(message.content || '').trim();
  if (!content) return true; // For example an attachment: the prompt keeps waiting.
  const session = clearSession(key);
  // Typing the command again answers the prompt with it, or asks again.
  if (parseDownloadCommand(content) !== null) {
    notify(session.prompt, 'Replaced by a newer download request.');
    return false;
  }
  if (content.toLowerCase() === 'cancel') {
    notify(session.prompt, 'Download cancelled.');
    return true;
  }
  await startDownload({ message, query: content });
  return true;
}

module.exports = {
  sessions,
  parseDownloadCommand,
  startDownloadSession,
  tryHandleDownloadFollowUp,
  clearSession,
  sessionKey
};
