// titleUtils.js
const path = require('path');

// Library metadata may be missing or malformed; anything that is not usable text becomes ''.
function cleanText(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' ? value.toWellFormed().trim() : '';
}

function firstText(...values) {
  for (const value of values) {
    const text = cleanText(value);
    if (text) return text;
  }
  return '';
}

function getTrackTitle(track) {
  return (
    firstText(track?.title, track?.videoTitle, track?.displayTitle, track?.realTitle) ||
    unsanitizeTitle(cleanText(track?.titleSan)) ||
    'Unknown track'
  );
}

function formatTrackName(track) {
  const title = getTrackTitle(track);
  const artist = cleanText(track?.artist);
  return artist ? `${artist} – ${title}` : title;
}

function sanitizeTitle(title) {
  return title
    .normalize('NFKD')
    .replace(/[/\\:*?"<>|]+/g, '') // Windows yasakları
    .replace(/[^\w\s\-.()&,'[\]]+/g, '') // dosya için güvenli karakter seti
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s/g, '_')
    .slice(0, 120);
}

function unsanitizeTitle(filePart) {
  return filePart.replace(/_/g, ' ').trim();
}

function parseCachedMp3Filename(file) {
  // Yeni biçim:  <id>_<sanitizedTitle>.mp3
  // Eski biçim:  <title>.mp3  (ID yok)
  const base = path.basename(file, path.extname(file));
  const m = base.match(/^([A-Za-z0-9_-]{11})_(.+)$/); // YouTube ID genelde 11 ama esnek bırakalım
  if (m) {
    return { id: m[1], titleSan: m[2], title: unsanitizeTitle(m[2]) };
  }
  // Legacy: baştan komple başlık
  return { id: null, titleSan: base, title: unsanitizeTitle(base) };
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = (Math.random() * (i + 1)) | 0;
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

module.exports = {
  cleanText,
  firstText,
  getTrackTitle,
  formatTrackName,
  sanitizeTitle,
  unsanitizeTitle,
  parseCachedMp3Filename,
  shuffle
};
