const { sessions } = require('../../core/sessionManager');
const { resolveGuildIdForBoundAwareCommand } = require('../../services/messageContextService');
const { findNextAutoplayTrack } = require('../../services/autoplayRuntimeService');
const { handlePlayRequest } = require('../../services/playService');
const {
  cancelAutoplay,
  claimAutoplaySelection,
  enableAutoplay
} = require('../../services/autoplaySchedulerService');
const { notify } = require('../../services/statusMessageService');
const { requestPlayerUpdate } = require('../../services/playerUiService');

module.exports = {
  async execute({ client, message, content }) {
    const guildId = resolveGuildIdForBoundAwareCommand(message);

    if (!guildId) {
      return message.reply('Nothing is playing.');
    }

    const session = sessions.get(guildId);
    if (!session) return message.reply('Nothing is playing.');

    session.autoplayClient = client;
    session.autoplayMessage = message;
    session.lastChannel = message.channel;

    const arg = content.split(/\s+/)[1]?.toLowerCase();

    if (arg === 'now') {
      if (!session.currentTrack && !session.lastAutoplayReferenceTrack) {
        return message.reply('Play a song before starting autoplay.');
      }

      notify(message, 'Finding the next song…');

      const claimed = claimAutoplaySelection(session);
      let next;

      try {
        // The song being prepared already is the next one; do not search for another.
        next = await (claimed || findNextAutoplayTrack(session));
      } catch (err) {
        console.error('[AutoplayCommand] ap now failed:', err);
        return message.reply('Couldn’t start autoplay. Please try again.');
      }

      if (!next) return message.reply('No suitable next track found.');
      return handlePlayRequest(client, message, next.url, {
        autoplay: { selection: next, reused: Boolean(claimed) }
      });
    }

    if (!session.autoplay) {
      const endedShuffle = enableAutoplay(session);
      requestPlayerUpdate(session, { force: true }).catch(() => {});

      return message.reply(endedShuffle ? 'Autoplay on. Library shuffle off.' : 'Autoplay on.');
    }

    session.autoplay = false;
    cancelAutoplay(session, 'disabled');
    requestPlayerUpdate(session, { force: true }).catch(() => {});
    return message.reply('Autoplay off.');
  }
};
