const routes = require('./registry');

const { latencyMonitor } = require('../services/latencyService');
const { tryHandleDownloadFollowUp } = require('../services/downloadCommandService');

async function handleMessage(client, message) {
  const startedAt = latencyMonitor.now();
  let finishMeasurement;
  try {
    if (message.author.bot) return;
    const content = message.content.trim();

    // A pending interactive download consumes the next message of its owner before any command
    // router can misread a song name as a playback command.
    if (await tryHandleDownloadFollowUp(message)) return;

    const route = routes.find((r) => r.matches(content));
    if (!route) return;

    finishMeasurement = latencyMonitor.measureCommand(message, ['reply'], startedAt);
    await route.handler.execute({ client, message, content, receivedAt: startedAt });
  } catch (err) {
    console.error('[messageCreate] Handler error:', err);
    try {
      await message.reply('Something went wrong. Please try again.');
    } catch {
      // An unavailable text channel must not break command cleanup.
    }
  } finally {
    finishMeasurement?.();
  }
}

module.exports = {
  handleMessage
};
