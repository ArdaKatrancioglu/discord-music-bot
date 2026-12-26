// Lyrics are stored separately; a lyrics field from an older library is not part of a track.
function normalizeTrack({ lyrics: _lyrics, ...track }) {
  const videoTitle = track.videoTitle ?? track.displayTitle ?? track.title ?? '';
  return {
    ...track,
    id: track.id ?? null,
    title: track.title || videoTitle,
    artist: track.artist || null,
    album: track.album || null,
    year: track.year || null,
    videoTitle,
    titleSan: track.titleSan ?? '',
    filePath: track.filePath ?? null,
    url: track.url ?? null,
    duration: track.duration ?? null,
    artworkUrl: track.artworkUrl || null,
    musicId: track.musicId || null
  };
}

module.exports = { normalizeTrack };
