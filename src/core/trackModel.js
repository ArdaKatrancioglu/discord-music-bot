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

// For tracks of the library, which may lack a video ID.
function isSameTrack(a, b) {
  return a.id && b.id ? a.id === b.id : Boolean(a.filePath) && a.filePath === b.filePath;
}

module.exports = { isSameTrack, normalizeTrack };
