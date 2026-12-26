const { formatTrackLinks, formatTrackList } = require('../../utils/discordText');
const { sessions } = require('../../core/sessionManager');
const { resolveGuildIdForBoundAwareCommand } = require('../../services/messageContextService');

module.exports = {
  async execute({ message }) {
    const guildId = resolveGuildIdForBoundAwareCommand(message);

    if (!guildId) {
      return message.reply('Join a voice channel first.');
    }

    const session = sessions.get(guildId);
    if (!session || (!session.currentTrack && !session.queue.length)) {
      return message.reply('The queue is empty.');
    }

    const now = session.currentTrack ? `Now: **${formatTrackLinks(session.currentTrack)}**\n` : '';
    // Leaves room for the headings and the count of tracks that are not listed.
    const list = formatTrackList(session.queue.slice(0, 15), Math.max(0, 1900 - now.length));
    const remaining = session.queue.length - list.shown;
    return message.reply(
      `${now}${list.text ? `\n**Up next**\n${list.text}` : ''}${remaining > 0 ? `\n+${remaining} more` : ''}`
    );
  }
};
