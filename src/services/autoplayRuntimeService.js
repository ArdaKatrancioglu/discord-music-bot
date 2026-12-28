const { NOOP_TRACE } = require('./perfService');

function getAutoplayReferenceTrack(session) {
  if (session.queue?.length > 0) {
    return session.queue[session.queue.length - 1];
  }

  if (session.currentTrack) {
    return session.currentTrack;
  }

  if (session.lastAutoplayReferenceTrack) {
    return session.lastAutoplayReferenceTrack;
  }

  return null;
}

function shouldPrepareAutoplay(session) {
  if (!session.autoplay) return false;
  if (session.autoplayInProgress) return false;
  if (session.queue.length > 0) return false;
  if (!session.currentTrack) return true;

  if (!session.currentTrack.duration || !session.trackStartedAt) {
    return false;
  }

  const elapsedSeconds = (Date.now() - session.trackStartedAt) / 1000;
  const remainingSeconds = session.currentTrack.duration - elapsedSeconds;

  return remainingSeconds <= (session.autoplayLookaheadSeconds || 60);
}

// The next song from the library that sounds similar, or null to search for one instead.
function findSimilarLibraryTrack(session, referenceTrack, trace) {
  try {
    // Loaded lazily for the same reason as autoplayService below.
    const { findSimilarTrack } = require('./similarityService');
    const selected = trace.measure(
      'autoplay_selection_ms',
      () => findSimilarTrack(session, referenceTrack),
      (found) => ({ found: Boolean(found), similarity: found?.similarity.toFixed(3) })
    );
    if (!selected) return null;
    const { track, similarity, selectionWeight, cluster, referenceCluster } = selected;
    const { baseWeight, adjustedWeight } = selected;
    console.log(
      `[Autoplay] Similar track ${track.id} (similarity ${similarity.toFixed(3)},` +
        ` chance ${(selectionWeight * 100).toFixed(0)}%,` +
        ` cluster ${referenceCluster ?? 'none'} -> ${cluster ?? 'none'},` +
        ` bonus ${adjustedWeight !== baseWeight ? 'applied' : 'not applied'},` +
        ` weight ${baseWeight.toFixed(4)} -> ${adjustedWeight.toFixed(4)})`
    );
    return {
      url: `https://www.youtube.com/watch?v=${track.id}`,
      title: track.title,
      artist: track.artist || null,
      source: 'similarity',
      score: similarity,
      referenceTrack,
      selectionWeight
    };
  } catch (error) {
    console.warn('[Autoplay] Similarity selection failed; searching instead:', error?.message);
    return null;
  }
}

async function findNextAutoplayTrack(session, trace = NOOP_TRACE) {
  if (!session.autoplay) {
    throw new Error('Autoplay is disabled.');
  }

  if (session.autoplayInProgress) {
    throw new Error('Autoplay lookup is already in progress.');
  }

  const referenceTrack = getAutoplayReferenceTrack(session);

  if (!referenceTrack) {
    throw new Error('No autoplay reference track found.');
  }

  const similar = findSimilarLibraryTrack(session, referenceTrack, trace);
  if (similar) return similar;

  if (!referenceTrack.url) {
    throw new Error(
      `Autoplay reference track has no URL: ${referenceTrack.title || 'unknown title'}`
    );
  }

  session.autoplayInProgress = true;

  try {
    // Load lazily to avoid sessionManager -> scheduler -> runtime -> autoplayService
    // resolving autoplayService while sessionManager is still partially initialized.
    const { findAutoplayCandidate } = require('./autoplayService');
    const recentHistory = session.recentHistory || [];

    const historyUrls = [
      referenceTrack.url,
      ...recentHistory.map((t) => t.url).filter(Boolean),
      ...(session.queue || []).map((t) => t.url).filter(Boolean),
      ...(session.loopQueue || []).map((t) => t.url).filter(Boolean),
      session.currentTrack?.url
    ].filter(Boolean);

    const result = await findAutoplayCandidate(referenceTrack.url, historyUrls, {
      historyTracks: recentHistory,
      selectionMode: 'roulette'
    });

    if (!result) {
      throw new Error('Autoplay candidate search returned no result.');
    }

    if (!result.selected) {
      throw new Error('Autoplay could not find a reliable candidate.');
    }

    const selected = result.selected;
    const url = selected.track.webpage_url || selected.track.url;

    if (!url) {
      throw new Error(
        `Selected autoplay candidate has no URL: ${selected.track.title || 'unknown title'}`
      );
    }

    return {
      url,
      title: selected.track.title,
      artist: selected.track.artist || null,
      source: selected.source,
      score: selected.score,
      maxRecentSimilarity: selected.maxRecentSimilarity,
      diversityPenalty: selected.diversityPenalty || 0,
      referenceTrack,
      selectionWeight: selected.selectionWeight
    };
  } finally {
    session.autoplayInProgress = false;
  }
}

module.exports = {
  getAutoplayReferenceTrack,
  shouldPrepareAutoplay,
  findNextAutoplayTrack
};
