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

// One line per event, with the details as JSON. "selection" is about which song was chosen, and
// "playback" about where its audio came from.
function logAutoplay(event, details) {
  console.log(`[Autoplay] ${event} ${JSON.stringify(details)}`);
}

function logSelection(referenceTrack, details) {
  logAutoplay('selection', {
    mode: 'autoplay',
    reference_id: referenceTrack?.id ?? null,
    reference_key: null,
    reference_title: referenceTrack?.title ?? null,
    source: 'external-search',
    eligible_candidates: 0,
    fallback_reason: null,
    ...details
  });
}

// Chooses the next song from the library by its sound. Returns { selection } or, when a song has to
// be searched for instead, { fallbackReason, referenceKey }.
function selectFromGraph(session, referenceTrack, trace = NOOP_TRACE, mode = 'autoplay') {
  try {
    // Loaded lazily for the same reason as autoplayService below.
    const { findSimilarTrack } = require('./similarityService');
    const { selected, referenceKey, fallbackReason } = trace.measure(
      'autoplay_selection_ms',
      () => findSimilarTrack(session, referenceTrack),
      ({ selected }) => ({
        found: Boolean(selected),
        similarity: selected?.similarity.toFixed(3)
      })
    );
    if (!selected) return { fallbackReason, referenceKey };
    const { track, similarity, selectionWeight, baseWeight, adjustedWeight } = selected;
    logSelection(referenceTrack, {
      mode,
      reference_key: referenceKey,
      source: 'similarity-graph',
      eligible_candidates: selected.candidateCount,
      selected_id: track.id,
      selected_key: selected.key,
      selected_title: track.title,
      similarity: Number(similarity.toFixed(4)),
      chance: Number(selectionWeight.toFixed(4)),
      reference_cluster: selected.referenceCluster,
      selected_cluster: selected.cluster,
      cluster_bonus_applied: adjustedWeight !== baseWeight
    });
    return {
      selection: {
        id: track.id,
        url: `https://www.youtube.com/watch?v=${track.id}`,
        title: track.title,
        artist: track.artist || null,
        source: 'similarity',
        score: similarity,
        referenceTrack,
        selectionWeight,
        libraryTrack: track
      }
    };
  } catch (error) {
    console.warn('[Autoplay] Similarity selection failed:', error?.message);
    return { fallbackReason: 'similarity-error' };
  }
}

// The next song in library mode, ready to play, or null when the library has none. It follows the
// last played song in the graph. Without a suitable neighbor it is a random library song: this mode
// never searches elsewhere. It is chosen only when it is needed, so it always fits that song.
function findNextLibraryTrack(session) {
  const { findRandomTrack } = require('./similarityService');
  const referenceTrack = session.lastAutoplayReferenceTrack;
  let { selection, fallbackReason, referenceKey } = referenceTrack
    ? selectFromGraph(session, referenceTrack, NOOP_TRACE, 'library')
    : { fallbackReason: 'no-reference' };
  if (!selection) {
    const libraryTrack = findRandomTrack(session, referenceTrack);
    if (!libraryTrack) return null;
    selection = { id: libraryTrack.id, source: 'library-random', libraryTrack };
    logSelection(referenceTrack, {
      mode: 'library',
      reference_key: referenceKey ?? null,
      source: 'library-random',
      selected_id: libraryTrack.id,
      selected_title: libraryTrack.title ?? null,
      similarity: null,
      cluster_bonus_applied: false,
      fallback_reason: fallbackReason
    });
  }
  const track = { ...selection.libraryTrack, source: 'cache' };
  markAutoplayTrack(track, { selection });
  return track;
}

const SOURCE_NAMES = { similarity: 'similarity-graph', 'library-random': 'library-random' };

// How a track in the queue or player was chosen, until its playback has been logged.
const autoplayTracks = new WeakMap();

function markAutoplayTrack(track, { selection, reused = false, prefetched = false }) {
  autoplayTracks.set(track, { selection, reused, prefetched });
}

function logAutoplayPlayback(track) {
  const chosen = track && autoplayTracks.get(track);
  if (!chosen) return;
  autoplayTracks.delete(track);
  const { selection, reused, prefetched } = chosen;
  logAutoplay('playback', {
    selected_id: selection.id ?? null,
    played_id: track.id ?? null,
    title: track.title ?? null,
    source: SOURCE_NAMES[selection.source] || 'external-search',
    audio_cache: track.source === 'cache' ? 'hit' : 'miss',
    prefetched,
    // Whether the song was chosen before it was needed.
    selection_reused: reused || prefetched
  });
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

  const { selection, fallbackReason, referenceKey } = selectFromGraph(
    session,
    referenceTrack,
    trace
  );
  if (selection) return selection;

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
    const { extractYouTubeVideoId } = require('../core/youtubeMetadata');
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

    const id = selected.track.id || extractYouTubeVideoId(url);
    logSelection(referenceTrack, {
      reference_key: referenceKey ?? null,
      external_source: selected.source ?? null,
      selected_id: id,
      selected_title: selected.track.title ?? null,
      fallback_reason: fallbackReason
    });

    return {
      id,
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
  findNextAutoplayTrack,
  findNextLibraryTrack,
  logAutoplayPlayback,
  markAutoplayTrack,
  selectFromGraph
};
