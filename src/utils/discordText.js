// Markdown for message content and embed descriptions. Footers, titles and buttons do not
// render links and use formatTrackName instead.
const { artistCredits } = require('../core/profileLinks');
const { cleanText, formatTrackName, getTrackTitle } = require('./titleUtils');

const MAX_LINKED_URL_LENGTH = 512;

function escapeMarkdown(value) {
  return String(value || '').replace(/([\\`*_{}[\]<>|~])/g, '\\$1');
}

// Plain text when the URL is missing or could end the link early. suppressPreview is for message
// content, where Discord would otherwise attach a preview of every link.
function markdownLink(label, url, { suppressPreview = false } = {}) {
  const text = escapeMarkdown(label);
  if (!url || !/^https?:\/\/[^\s<>]+$/.test(url)) return text;
  const target = url.replace(/\(/g, '%28').replace(/\)/g, '%29');
  if (target.length > MAX_LINKED_URL_LENGTH) return text;
  return `[${text}](${suppressPreview ? `<${target}>` : target})`;
}

// "[A](…), [B](…)": every artist has their own link. Links are dropped, last first, rather than
// exceeding maxLength.
function formatArtists(track, { text, maxLength = Infinity, suppressPreview = false } = {}) {
  const credits = artistCredits(track, text);
  const plain = credits.map(({ name }) => escapeMarkdown(name));
  let length = plain.join(', ').length;
  return credits
    .map(({ name, url }, index) => {
      const linked = markdownLink(name, url, { suppressPreview });
      if (length + linked.length - plain[index].length > maxLength) return plain[index];
      length += linked.length - plain[index].length;
      return linked;
    })
    .join(', ');
}

// Same wording as formatTrackName, with linked artists, for message content.
function formatTrackLinks(track) {
  const title = escapeMarkdown(getTrackTitle(track));
  const artist = cleanText(track?.artist);
  return artist
    ? `${formatArtists(track, { text: artist, suppressPreview: true })} – ${title}`
    : title;
}

// Numbered track lines within a message limit. All lines are kept as plain text first, and
// links are added from the top while they fit, so linking never hides a queued track.
function formatTrackList(tracks, maxLength) {
  const lines = tracks.map(
    (track, index) => `${index + 1}. ${escapeMarkdown(formatTrackName(track))}`
  );
  let length = lines.join('\n').length;
  while (lines.length > 1 && length > maxLength) length -= lines.pop().length + 1;
  lines.forEach((line, index) => {
    const linked = `${index + 1}. ${formatTrackLinks(tracks[index])}`;
    if (length + linked.length - line.length > maxLength) return;
    length += linked.length - line.length;
    lines[index] = linked;
  });
  return { text: lines.join('\n').slice(0, maxLength), shown: lines.length };
}

module.exports = {
  escapeMarkdown,
  formatArtists,
  formatTrackLinks,
  formatTrackList,
  markdownLink
};
