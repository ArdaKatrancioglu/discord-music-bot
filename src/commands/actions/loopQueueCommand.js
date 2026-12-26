const { formatTrackList } = require('../../utils/discordText');
const { sessions } = require('../../core/sessionManager');
const { resolveGuildIdForBoundAwareCommand } = require('../../services/messageContextService');

module.exports = {
  async execute({ message }) {
    const guildId = resolveGuildIdForBoundAwareCommand(message);

    if (!guildId) {
      return message.reply('Nothing is playing.');
    }

    const session = sessions.get(guildId);
    if (!session) return message.reply('Nothing is playing.');

    if (!session.looping || !session.loopQueue?.length) {
      return message.reply('Repeat is off.');
    }

    const list = formatTrackList(session.loopQueue.slice(0, 15), 1900);
    const remaining = session.loopQueue.length - list.shown;
    return message.reply(
      `**Repeat queue**\n${list.text}${remaining > 0 ? `\n+${remaining} more` : ''}`
    );
  }
};
