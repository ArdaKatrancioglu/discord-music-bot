const { performance } = require('perf_hooks');
const {
  findNextAutoplayTrack,
  logAutoplayPlayback,
  selectFromGraph
} = require('./autoplayRuntimeService');
const { cancelQueuedTraces, createTrace, traceFor } = require('./perfService');

// Prepares the next autoplay track while the current one plays, one track ahead at most. It stays
// in session.autoplayNext, outside the queue, so that anything the user queues comes first:
// { reference, state, selection, source, track, trace, startedAt }
//   reference  the track it was chosen for; it may only follow that one
//   state      'preparing', 'ready' (track is set) or 'failed'
//   selection  promise of the chosen song
//   source     how it was chosen, once that is known

// The modules below need sessionManager, which in turn loads this file.
const isActive = (session) =>
  !session.disconnecting &&
  require('../core/sessionManager').sessions.get(session.guildId) === session;

function isUsable(session, next = session.autoplayNext) {
  return (
    Boolean(next) &&
    session.autoplayNext === next &&
    next.state !== 'failed' &&
    session.autoplay &&
    !session.queue.length &&
    session.lastAutoplayReferenceTrack === next.reference &&
    isActive(session)
  );
}

const isAutoplayPreparing = (session) =>
  isUsable(session) && session.autoplayNext.state === 'preparing';
const isAutoplayPrepared = (session) => isUsable(session) && session.autoplayNext.state === 'ready';

function clearRetry(session) {
  clearTimeout(session.autoplayTimer);
  session.autoplayTimer = null;
}

function discard(session, reason) {
  const next = session.autoplayNext;
  session.autoplayNext = null;
  if (!next || next.state === 'failed') return;
  next.trace.event('autoplay_invalidated', { reason, state: next.state });
  // Work that is still running notices this itself and ends its own trace.
  if (next.track) cancelQueuedTraces([next.track], reason);
}

function cancelAutoplay(session, reason) {
  clearRetry(session);
  discard(session, reason);
}

// Call when another track has become the current one.
function discardOutdatedAutoplay(session) {
  clearRetry(session);
  const next = session.autoplayNext;
  if (!next) return;
  // Repeating the same song keeps its successor, but gives a failed one another chance.
  if (next.reference !== session.currentTrack || next.state === 'failed') {
    discard(session, 'track-changed');
  }
}

// Call whenever the next autoplay track could be needed; does nothing if it is not, or if it is
// being prepared already. `isRetry` marks the second and last attempt for the current track, and
// `selection` is a song that was chosen for it already.
function prepareAutoplay(session, { isRetry = false, selection = null } = {}) {
  if (!session.autoplay || !session.autoplayClient || !session.autoplayMessage) return;
  if (!session.currentTrack || session.queue.length || !isActive(session)) return;
  // Library shuffle refills the queue by itself.
  if (session.repeatCache && session.cachePool?.length) return;
  if (isUsable(session)) return;
  if (session.autoplayNext?.state === 'failed' && !isRetry) return;
  discard(session, 'replaced');
  clearRetry(session);

  const next = {
    reference: session.currentTrack,
    state: 'preparing',
    selection: null,
    source: null,
    track: null,
    trace: createTrace(),
    startedAt: performance.now()
  };
  session.autoplayNext = next;
  next.trace.phase('autoplay_discovery');
  // An outdated search cannot be interrupted. Waiting for it keeps the searches of a guild one at
  // a time, and skipping through songs only searches for the last of them.
  const previous = session.autoplaySearch;
  next.selection = (async () => {
    if (selection) return selection;
    await previous;
    if (!next.claimed && !isUsable(session, next)) return null;
    return next.trace.measure('autoplay_discovery', () =>
      findNextAutoplayTrack(session, next.trace)
    );
  })();
  if (!selection) session.autoplaySearch = next.selection.catch(() => {});
  prepare(session, next, isRetry);
}

// Runs in the background and never rejects.
async function prepare(session, next, isRetry) {
  const isCurrent = () => isUsable(session, next);
  try {
    const selection = await next.selection;
    next.source = selection?.source ?? null;
    if (isCurrent()) {
      const { handlePlayRequest } = require('./playService');
      await handlePlayRequest(session.autoplayClient, session.autoplayMessage, selection.url, {
        autoplay: { selection },
        prefetch: {
          session,
          guildId: session.guildId,
          trace: next.trace,
          isCurrent,
          deliver: (track) => deliver(session, next, track)
        }
      });
    }
    if (next.track) return;
    if (isCurrent()) throw new Error('The selected song could not be prepared.');
  } catch (error) {
    if (isCurrent()) {
      next.state = 'failed';
      next.trace.finish('failure', { reason: 'autoplay-failed' });
      console.error('[Autoplay] Could not prepare the next track:', error?.stderr || error);
      if (!isRetry && scheduleRetry(session)) return;
      try {
        await session.lastChannel?.send?.('Couldn’t continue autoplay. Please try again.');
      } catch {
        // The failure has already been logged above.
      }
      return;
    }
  }
  next.trace.finish('cancelled', { reason: 'prefetch-obsolete' });
  if (session.autoplayNext === next) discard(session, 'queue-used');
}

function deliver(session, next, track) {
  const isWaiting = !session.currentTrack;
  if (!isUsable(session, next)) {
    traceFor(track).finish('cancelled', { reason: 'prefetch-obsolete' });
    return { startedImmediately: false };
  }
  next.track = track;
  next.state = 'ready';
  next.trace.record('autoplay_prefetch', performance.now() - next.startedAt, {
    cache: track.source === 'cache' ? 'hit' : 'miss',
    ready_before_end: !isWaiting
  });
  if (!isWaiting) {
    traceFor(track).markQueued(false);
    return { startedImmediately: false };
  }
  // The previous track ended in the meantime.
  session.autoplayNext = null;
  session.autoplayTransition = { track, trace: next.trace, readyBeforeEnd: false };
  return require('./cacheService').queueTrackIntoSession(session, session.guildId, track);
}

// Autoplay and the library shuffle both decide what follows, so autoplay replaces the shuffle and
// what is left of it in the queue. Songs that were queued by hand stay. Returns whether a shuffle
// was ended.
function enableAutoplay(session) {
  const shuffled = session.queue.filter((track) => track.libraryShuffle);
  const endedShuffle = Boolean(session.repeatCache || shuffled.length);
  session.autoplay = true;
  session.repeatCache = false;
  session.cachePool = [];
  cancelQueuedTraces(shuffled, 'autoplay-enabled');
  session.queue = session.queue.filter((track) => !track.libraryShuffle);
  prepareAutoplay(session);
  return endedShuffle;
}

// Call when a library track has been analyzed. A song that was downloaded just now has no embedding
// when it starts, so its successor was searched for; the graph has priority if it has one after all.
function reconsiderAutoplay(key) {
  const { getTrackKey } = require('../core/musicIndex');
  for (const session of require('../core/sessionManager').sessions.values()) {
    const next = session.autoplayNext;
    if (!next || next.source === 'similarity') continue;
    if (!session.autoplay || session.queue.length || !isActive(session)) continue;
    if (next.reference !== session.currentTrack || getTrackKey(next.reference) !== key) continue;
    const { selection } = selectFromGraph(session, next.reference);
    if (!selection) continue;
    cancelAutoplay(session, 'reference-analyzed');
    prepareAutoplay(session, { selection });
  }
}

// Close to the end of the track, when a temporary problem may be over.
function scheduleRetry(session) {
  const duration = Number(session.currentTrack?.duration);
  if (!Number.isFinite(duration) || duration <= 0 || !session.trackStartedAt) return false;
  const elapsedSeconds = (Date.now() - session.trackStartedAt) / 1000;
  const delaySeconds = duration - elapsedSeconds - (session.autoplayLookaheadSeconds || 60);
  if (delaySeconds <= 0) return false;
  session.autoplayTimer = setTimeout(() => {
    session.autoplayTimer = null;
    prepareAutoplay(session, { isRetry: true });
  }, delaySeconds * 1000);
  return true;
}

// Hands over the prepared track once the queue is empty and its reference track has ended.
function takeAutoplayTrack(session) {
  if (!isAutoplayPrepared(session)) return null;
  const { track, trace } = session.autoplayNext;
  session.autoplayNext = null;
  session.autoplayTransition = { track, trace, readyBeforeEnd: true };
  return track;
}

// The song chosen by a preparation that is running or done, for a request that plays it now.
function claimAutoplaySelection(session) {
  if (!isUsable(session)) return null;
  const { selection } = session.autoplayNext;
  session.autoplayNext.claimed = true;
  discard(session, 'requested-now');
  return selection;
}

// Reports an autoplay track that starts, and how long it was silent before it.
function noteAutoplayStarted(session) {
  logAutoplayPlayback(session.currentTrack);
  const transition = session.autoplayTransition;
  const endedAt = session.playbackEndedAt;
  session.autoplayTransition = null;
  session.playbackEndedAt = null;
  if (transition?.track !== session.currentTrack || !session.currentTrack || !endedAt) return;
  transition.trace.record('autoplay_transition', performance.now() - endedAt, {
    ready_before_end: transition.readyBeforeEnd
  });
}

module.exports = {
  cancelAutoplay,
  claimAutoplaySelection,
  discardOutdatedAutoplay,
  enableAutoplay,
  isAutoplayPrepared,
  isAutoplayPreparing,
  noteAutoplayStarted,
  prepareAutoplay,
  reconsiderAutoplay,
  takeAutoplayTrack
};
