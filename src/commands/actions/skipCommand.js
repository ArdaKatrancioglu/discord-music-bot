const { sessions } = require('../../core/sessionManager');
const { resolveGuildIdForBoundAwareCommand } = require('../../services/messageContextService');
const { skipSession } = require('../../services/sessionControlService');
const { findNextAutoplayTrack } = require('../../services/autoplayRuntimeService');
const {
  isAutoplayPrepared,
  isAutoplayPreparing
} = require('../../services/autoplaySchedulerService');
const { handlePlayRequest } = require('../../services/playService');
const { notify } = require('../../services/statusMessageService');

module.exports = {
  async execute({ client, message }) {
    const guildId = resolveGuildIdForBoundAwareCommand(message);

    if (!guildId) {
      return message.reply('Nothing is playing.');
    }

    const session = sessions.get(guildId);

    if (!session) {
      return message.reply('Nothing is playing.');
    }

    if (!session.currentTrack) {
      if (session.autoplay && session.queue.length === 0 && session.lastAutoplayReferenceTrack) {
        notify(message, 'Finding the next song…');
        // It starts by itself as soon as it is ready.
        if (isAutoplayPreparing(session)) return;

        const next = await findNextAutoplayTrack(session);

        if (next) {
          return handlePlayRequest(client, message, next.url, { autoplay: { selection: next } });
        }

        return message.reply('No suitable next track found.');
      }

      return message.reply('Nothing to skip.');
    }

    const preparedNext = isAutoplayPrepared(session);
    const skipped = skipSession(session);

    notify(message, `Skipped · ${skipped || 'Track'}`);

    // The player continues with a prepared song by itself.
    if (session.autoplay && session.queue.length === 0 && !preparedNext) {
      notify(message, 'Finding the next song…');
      if (isAutoplayPreparing(session)) return;

      const next = await findNextAutoplayTrack(session);

      if (next) {
        return handlePlayRequest(client, message, next.url, { autoplay: { selection: next } });
      }

      return message.reply('No suitable next track found.');
    }
  }
};
