// Profile URLs of artists and uploaders, built only from identifiers a provider returned.
// A name is never turned into a URL, and an uploader is never treated as an artist.
const { normalizeText } = require('./searchText');

// Channel IDs only. Other browse IDs (MPRE… albums, VL… playlists, FEmusic_… pages, MPLA…
// library artists) are not addressable as /channel/.
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const MUSIC_HOST = 'music.youtube.com';
const YOUTUBE_HOSTS = ['www.youtube.com', 'youtube.com', 'm.youtube.com'];

function isChannelId(value) {
  return typeof value === 'string' && CHANNEL_ID.test(value);
}

// A provider's own profile URL, rebuilt from its validated parts. Anything else is null.
function providedProfileUrl(value, hosts) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!hosts.includes(url.hostname) || url.port || url.username || url.password) return null;
  const [, kind, id, ...rest] = url.pathname.replace(/\/$/, '').split('/');
  const host = hosts[0];
  if (kind === 'channel' && isChannelId(id) && !rest.length) return `https://${host}/channel/${id}`;
  if (/^@[\p{L}\p{N}._·-]{3,30}$/u.test(safeDecode(kind)) && id === undefined)
    return `https://${host}/${kind}`;
  return null;
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value || '');
  } catch {
    return '';
  }
}

// YouTube Music profile of a structured artist: { id, name, url? }.
function artistProfileUrl(artist) {
  return (
    providedProfileUrl(artist?.url, [MUSIC_HOST]) ||
    (isChannelId(artist?.id) ? `https://${MUSIC_HOST}/channel/${artist.id}` : null)
  );
}

// YouTube channel of whoever uploaded the video. Says nothing about who performs it.
function uploaderProfileUrl(track) {
  return (
    providedProfileUrl(track?.uploaderUrl, YOUTUBE_HOSTS) ||
    (isChannelId(track?.uploaderId)
      ? `https://${YOUTUBE_HOSTS[0]}/channel/${track.uploaderId}`
      : null)
  );
}

// The channel that uploaded the video, kept apart from the track's artists.
function uploaderFields(meta) {
  if (!meta?.uploader || !uploaderProfileUrl(meta)) return {};
  return {
    uploader: meta.uploader,
    uploaderId: meta.uploaderId || null,
    uploaderUrl: uploaderProfileUrl(meta)
  };
}

// The displayed artist text in parts, each with its own profile URL or null. Corrected names
// that no longer belong to a stored artist stay plain text.
function artistCredits(track, text = track?.artist) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const artists = Array.isArray(track?.artists)
    ? track.artists.filter((artist) => typeof artist?.name === 'string' && artist.name.trim())
    : [];
  const linked = (artist) => ({ name: artist.name, url: artistProfileUrl(artist) });
  // Names may contain commas themselves, so the complete stored credit is compared first.
  if (artists.length && artists.map((artist) => artist.name).join(', ') === text.trim())
    return artists.map(linked);
  const byName = new Map(artists.map((artist) => [normalizeText(artist.name), artist]));
  const whole = byName.get(normalizeText(text));
  if (whole) return [{ name: text.trim(), url: artistProfileUrl(whole) }];
  return text.split(/,\s+/).map((name) => {
    const artist = normalizeText(name) && byName.get(normalizeText(name));
    return { name, url: artist ? artistProfileUrl(artist) : null };
  });
}

module.exports = {
  artistCredits,
  artistProfileUrl,
  isChannelId,
  uploaderFields,
  uploaderProfileUrl
};
