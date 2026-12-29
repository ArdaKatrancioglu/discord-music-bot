const { cancelDownloads, startDownload } = require('../../services/musicDownloadService');
const {
  parseDownloadCommand,
  startDownloadSession
} = require('../../services/downloadCommandService');

module.exports = {
  async execute({ message, content, receivedAt }) {
    const query = parseDownloadCommand(content);
    // A bare `download` asks for the song name or URL; anything else starts immediately.
    if (!query) return startDownloadSession(message);
    // Without a running request, "cancel" is the name of a song.
    if (query.toLowerCase() === 'cancel' && cancelDownloads(message.author.id))
      return message.reply('Cancelling your download…');
    // Only the first answer is awaited: a playlist takes minutes and belongs to no command timing.
    await startDownload({ message, query, receivedAt });
  }
};
