const { prepareDownload } = require('../../services/musicDownloadService');
const { startDownloadSession } = require('../../services/downloadCommandService');

module.exports = {
  async execute({ message, content, receivedAt }) {
    let query = content;
    if (query.startsWith('!download')) query = query.slice('!download'.length);
    else if (query.startsWith('download')) query = query.slice('download'.length);
    query = query.trim();
    // A bare `download` asks for the song name or URL; anything else starts immediately.
    if (!query) return startDownloadSession(message);
    return prepareDownload({ message, query, receivedAt });
  }
};
