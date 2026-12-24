function normalizeQuery(query) {
  return String(query || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

class RepeatedQueryTracker {
  constructor() {
    this.byUser = new Map();
  }

  begin(userId, query) {
    const queryKey = normalizeQuery(query);
    let state = this.byUser.get(userId);
    if (!state || state.queryKey !== queryKey) {
      state = { queryKey, lastServedTrack: null, excludedVideoIds: new Set() };
      this.byUser.set(userId, state);
    } else if (state.lastServedTrack) {
      // Read the ids now: the music ID may have been added after playback started.
      const { id, musicId } = state.lastServedTrack;
      for (const videoId of [id, musicId]) if (videoId) state.excludedVideoIds.add(videoId);
      state.lastServedTrack = null;
    }

    return {
      shouldTryYouTubeAlternative: state.excludedVideoIds.size > 0,
      excludedVideoIds: new Set(state.excludedVideoIds)
    };
  }

  markServed(userId, query, track) {
    const state = this.byUser.get(userId);
    if (!state || state.queryKey !== normalizeQuery(query)) return;
    state.lastServedTrack = track || null;
  }
}

module.exports = {
  RepeatedQueryTracker,
  normalizeQuery
};
