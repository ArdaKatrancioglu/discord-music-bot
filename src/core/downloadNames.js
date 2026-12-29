// User-facing names of downloaded files. Internal archive paths never depend on them.
const path = require('path');
const { cleanText, getTrackTitle } = require('../utils/titleUtils');
const { normalizeText } = require('./searchText');

// Common filesystems allow 255 bytes per name. The rest is room for an extension, the " (2)" of a
// duplicate, and what browsers append themselves.
const MAX_NAME_BYTES = 220;
// A long artist list must not push the song title out of the name.
const MIN_ARTIST_BYTES = 60;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com\d|lpt\d)(?=\.|$)/i;
const DASH = /\s+[-–—]\s+/;
const CREDIT_SEPARATOR = /\s*[,&+]\s*|\s+(?:feat\.?|ft\.?|featuring|with|and|ve|x|vs\.?)\s+/i;

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

// Cuts between characters as people see them, so an emoji or an accent is kept whole or dropped.
function truncateBytes(text, maxBytes) {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let length = 0;
  let result = '';
  for (const { segment } of graphemes.segment(text)) {
    length += Buffer.byteLength(segment);
    if (length > maxBytes) break;
    result += segment;
  }
  return result;
}

// Preserves Unicode; only characters that break a path, a ZIP entry or the displayed order go.
function sanitizeFileName(name, { maxBytes = MAX_NAME_BYTES, fallback = 'track' } = {}) {
  const cleaned = String(name || '')
    .toWellFormed()
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/[/\\:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '');
  const result = truncateBytes(cleaned, maxBytes).replace(/[.\s]+$/, '');
  if (!result) return fallback;
  return WINDOWS_DEVICE.test(result) ? `_${result}` : result;
}

const comparable = (value) => normalizeText(value) || cleanText(value).toLowerCase();

// Whether a title such as "INNA - Heaven" already names the artist.
function titleNamesArtist(title, artist, artists = []) {
  const parts = title.split(DASH);
  if (parts.length < 2) return false;
  const known = [artist, ...artists.map((entry) => entry?.name)]
    .map((name) => comparable(cleanText(name)))
    .filter(Boolean);
  const [first] = parts;
  return (
    known.includes(comparable(first)) ||
    known.includes(comparable(first.split(CREDIT_SEPARATOR)[0])) ||
    known.includes(comparable(parts.at(-1)))
  );
}

// "<artist> - <title>" without an extension, or the title alone when the artist is unknown.
function trackFileName(track) {
  const title = getTrackTitle(track);
  const artist = cleanText(track?.artist);
  if (!artist || titleNamesArtist(title, artist, track?.artists)) return sanitizeFileName(title);
  const separator = ' - ';
  const safeTitle = sanitizeFileName(title);
  const room = MAX_NAME_BYTES - separator.length - Buffer.byteLength(safeTitle);
  const safeArtist = sanitizeFileName(artist, {
    maxBytes: Math.max(MIN_ARTIST_BYTES, room),
    fallback: ''
  });
  return sanitizeFileName(safeArtist ? `${safeArtist}${separator}${safeTitle}` : safeTitle);
}

function trackEntryName(track) {
  return `${trackFileName(track)}${path.extname(track.filePath || '').toLowerCase()}`;
}

// Named after what the archive really contains, not after what was requested.
function archiveFileName({ tracks, username }) {
  if (tracks.length === 1) return `${trackFileName(tracks[0])}.zip`;
  const suffix = ` icin ${tracks.length} muzik`;
  const user = sanitizeFileName(username, {
    maxBytes: MAX_NAME_BYTES - suffix.length,
    fallback: 'user'
  });
  return `${user}${suffix}.zip`;
}

// Offers the exact name to current clients and a plain ASCII one to old ones (RFC 6266).
function contentDisposition(fileName) {
  const ascii = fileName
    .replace(/ı/g, 'i')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^\x20-\x7e]|["\\%]/g, '_');
  const encoded = encodeURIComponent(fileName.toWellFormed()).replace(
    /['()*!]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

module.exports = {
  MAX_NAME_BYTES,
  archiveFileName,
  contentDisposition,
  sanitizeFileName,
  trackEntryName,
  trackFileName
};
