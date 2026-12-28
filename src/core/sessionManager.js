const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  StreamType
} = require('@discordjs/voice');

const { performance } = require('perf_hooks');
const { openOpusStream } = require('./opusPassthrough');
const {
  cancelAutoplay,
  discardOutdatedAutoplay,
  noteAutoplayStarted,
  prepareAutoplay,
  takeAutoplayTrack
} = require('../services/autoplaySchedulerService');
const { findNextLibraryTrack } = require('../services/autoplayRuntimeService');
const { isSameTrack } = require('./trackModel');
const { startLyricsWorker, stopLyricsWorker } = require('../services/lyricsService');
const { recordPlaybackEnd, recordPlaybackStart } = require('../services/analyticsService');
const {
  NOOP_TRACE,
  cancelQueuedTraces,
  measureAudioResource,
  takeTrace,
  watchPlayback,
  watchVoiceReady
} = require('../services/perfService');

const sessions = new Map();
const retainedPlayerUis = new Map();
const userDefaultVC = new Map();
const IDLE_TIMEOUT_MS = 2 * 60 * 1000;
// The longest exclusion window that can be configured for similarity autoplay.
const PLAYED_TRACKS_LIMIT = 500;

function clearIdleDisconnectTimer(session) {
  if (session?.idleDisconnectTimer) {
    clearTimeout(session.idleDisconnectTimer);
    session.idleDisconnectTimer = null;
  }
}

function retainPlayerUiState(guildId, session) {
  if (!guildId || !session?.playerMessage) return false;
  retainedPlayerUis.set(guildId, {
    playerMessage: session.playerMessage,
    playerMessageId: session.playerMessageId || session.playerMessage.id || null,
    playerChannelId: session.playerChannelId || session.playerMessage.channelId || null,
    playerUiSignature: session.playerUiSignature || null
  });
  return true;
}

function getRetainedPlayerUiState(guildId) {
  return retainedPlayerUis.get(guildId) || null;
}

function scheduleIdleDisconnect(guildId, session) {
  clearIdleDisconnectTimer(session);

  session.idleDisconnectTimer = setTimeout(async () => {
    const activeSession = sessions.get(guildId);
    if (!activeSession || activeSession !== session) return;
    if (activeSession.currentTrack || activeSession.queue.length > 0) return;
    if (activeSession.autoplay) return;
    activeSession.disconnecting = true;
    retainPlayerUiState(guildId, activeSession);

    try {
      await activeSession.lastChannel?.send('Disconnected after inactivity.');
    } catch {
      // The channel may have disappeared while the idle timer was pending.
    }

    cancelAutoplay(activeSession, 'disconnected');
    clearIdleDisconnectTimer(activeSession);
    retainPlayerUiState(guildId, activeSession);

    try {
      activeSession.connection?.destroy();
    } catch {
      // The voice connection may already be destroyed.
    }

    if (sessions.get(guildId) === activeSession) sessions.delete(guildId);
  }, IDLE_TIMEOUT_MS);
}

async function disconnectIfChannelEmpty(guildId, guild) {
  const session = sessions.get(guildId);
  if (!session || !guild) return false;

  const channelId = session.connection?.joinConfig?.channelId;
  if (!channelId) return false;

  const voiceChannel = guild.channels?.cache?.get(channelId);
  if (!voiceChannel?.members) return false;

  const nonBotMembers = voiceChannel.members.filter((member) => !member.user?.bot);
  if (nonBotMembers.size > 0) return false;

  cancelAutoplay(session, 'disconnected');
  clearIdleDisconnectTimer(session);
  session.disconnecting = true;
  retainPlayerUiState(guildId, session);
  session.lyricsEnabled = false;
  require('../services/sessionControlService').stopSession(session);
  await session.playerUiUpdateQueue?.catch(() => {});
  retainPlayerUiState(guildId, session);

  try {
    await session.lastChannel?.send('Disconnected from the empty voice channel.');
  } catch {
    // Leaving the voice channel must continue even if the status message fails.
  }

  try {
    session.connection?.destroy();
  } catch {
    // The voice connection may already be destroyed.
  }

  if (sessions.get(guildId) === session) sessions.delete(guildId);
  return true;
}

function attachPlayerEvents(guildId) {
  const session = sessions.get(guildId);
  if (!session || session._eventsAttached) return;

  session._eventsAttached = true;
  // Also reported when playback resumes; preparing the same track twice is ruled out there.
  session.player.on(AudioPlayerStatus.Playing, () => {
    noteAutoplayStarted(session);
    prepareAutoplay(session);
  });
  session.player.on(AudioPlayerStatus.Idle, () => {
    session.playbackEndedAt = performance.now();
    recordPlaybackEnd(session, 'completed');
    playNext(guildId);
  });
  session.player.on('error', (error) => {
    recordPlaybackEnd(session, 'error');
    console.warn('[Playback] Audio player error:', error.message);
  });
}

function connectVoice(guildId, channelId, adapterCreator, trace) {
  const connection = trace.measure('voice_connect', () =>
    joinVoiceChannel({
      channelId,
      guildId,
      adapterCreator
    })
  );
  // joinVoiceChannel may return an existing connection. Without a listener, Node ends the
  // process on a network error; the voice library changes the connection state itself.
  if (!connection.listenerCount('error')) {
    connection.on('error', (error) => {
      console.warn('[Voice] Connection error:', { guildId, errorMessage: error?.message });
    });
  }
  return connection;
}

function createSession(guildId, channelId, adapterCreator, trace) {
  const connection = connectVoice(guildId, channelId, adapterCreator, trace);

  const player = createAudioPlayer();
  connection.subscribe(player);

  const retainedPlayerUi = getRetainedPlayerUiState(guildId);
  const session = {
    guildId,
    connection,
    player,

    queue: [],
    currentTrack: null,
    lastChannel: null,

    repeatCache: false,
    cachePool: [],
    unplayableTracks: [],

    looping: false,
    loopCount: 0,
    loopQueue: [],
    loopIndex: 0,

    downloadGeneration: 0,

    autoplay: false,
    autoplayInProgress: false,
    autoplayNext: null,
    autoplayLookaheadSeconds: 60,
    autoplayTimer: null,
    autoplayClient: null,
    autoplayMessage: null,
    lastAutoplayReferenceTrack: null,
    trackStartedAt: null,
    pausedAt: null,
    pausedDurationMs: 0,
    playbackGeneration: 0,
    playbackAnalyticsRecordedGeneration: null,
    idleDisconnectTimer: null,
    disconnecting: false,

    lyricsEnabled: true,
    lyricsChannel: null,
    lyricsStatus: 'loading',
    lyricsLines: null,
    currentLyricIndex: -1,
    lyricsGeneration: 0,
    lyricsAbortController: null,
    lyricsWake: null,
    lyricsTask: null,
    lyricsInteraction: null,

    playerMessage: retainedPlayerUi?.playerMessage || null,
    playerMessageId: retainedPlayerUi?.playerMessageId || null,
    playerChannelId: retainedPlayerUi?.playerChannelId || null,
    playerUiSignature: retainedPlayerUi?.playerUiSignature || null,
    playerUiUpdateQueue: null,
    playerUiTimer: null,

    recentHistory: [],
    recentHistoryLimit: 5,
    playedTracks: []
  };

  sessions.set(guildId, session);
  attachPlayerEvents(guildId);

  return session;
}

function ensureSession(guildId, channelId, adapterCreator, trace = NOOP_TRACE) {
  let session = sessions.get(guildId);

  if (!session || session.disconnecting) {
    session = createSession(guildId, channelId, adapterCreator, trace);
    watchVoiceReady(trace, session.connection);
    return session;
  }

  if (
    session.connection.joinConfig.channelId !== channelId ||
    session.connection.joinConfig.guildId !== guildId
  ) {
    try {
      session.connection.destroy();
    } catch {
      // Rejoining can continue when the old connection is already gone.
    }

    const connection = connectVoice(guildId, channelId, adapterCreator, trace);

    connection.subscribe(session.player);
    session.connection = connection;
  } else {
    trace.skip('voice_connect', 'existing-connection');
  }
  watchVoiceReady(trace, session.connection);

  return session;
}

// Forgets a track that cannot be started, so that repeating it cannot loop forever.
function dropUnplayableTrack(session, track) {
  if (session.repeatCache) {
    session.cachePool = (session.cachePool || []).filter((item) => !isSameTrack(item, track));
    session.unplayableTracks = [...(session.unplayableTracks || []), track];
  }
  if (!session.looping) return;
  session.loopQueue = session.loopQueue.filter((item) => item !== track);
  // playNext advances the index first, so step back to continue with the following track.
  session.loopIndex--;
  if (!session.loopQueue.length) {
    session.looping = false;
    session.loopCount = 0;
    session.loopIndex = 0;
  }
}

// Player events call this without awaiting it, so it must never reject.
async function playNext(guildId) {
  try {
    await startNextTrack(guildId);
  } catch (error) {
    console.error('[Playback] Could not advance the queue:', { guildId }, error);
  }
}

async function startNextTrack(guildId) {
  const session = sessions.get(guildId);
  if (!session || session.disconnecting) {
    cancelQueuedTraces(session?.queue, 'session-closed');
    return;
  }

  const channel = session.lastChannel;
  clearIdleDisconnectTimer(session);
  stopLyricsWorker(session);

  if (!session.queue.length && !(session.looping && session.currentTrack)) {
    const next = session.repeatCache ? findNextLibraryTrack(session) : takeAutoplayTrack(session);
    if (next) session.queue.push(next);
  }

  if (!session.queue.length && !(session.looping && session.currentTrack)) {
    session.currentTrack = null;

    const { requestPlayerUpdate, stopPlayerUiUpdater } = require('../services/playerUiService');
    stopPlayerUiUpdater(session);
    requestPlayerUpdate(session, { force: true, stopped: true }).catch(() => {});

    if (channel?.send) {
      try {
        await channel.send('Queue finished.');
      } catch {
        // Playback cleanup should not fail because the text channel is unavailable.
      }
    }

    scheduleIdleDisconnect(guildId, session);
    return;
  }

  let track;

  if (session.looping && session.currentTrack && session.loopQueue.length) {
    session.loopIndex = (session.loopIndex + 1) % session.loopQueue.length;
    track = session.loopQueue[session.loopIndex];
  } else {
    track = session.queue.shift();
  }

  if (!track) return;

  const trace = takeTrace(track);
  trace.markDequeued();
  session.currentTrack = track;
  session.playbackGeneration++;
  session.trackStartedAt = Date.now();
  session.pausedAt = null;
  session.pausedDurationMs = 0;
  const previousReference = session.lastAutoplayReferenceTrack;
  session.lastAutoplayReferenceTrack = track;

  if (track?.url) {
    const limit = session.recentHistoryLimit || 5;

    session.recentHistory = [
      track,
      ...(session.recentHistory || []).filter((t) => {
        if (!t) return false;
        if (track.url && t.url === track.url) return false;
        if (track.id && t.id === track.id) return false;
        return true;
      })
    ].slice(0, limit);
  }

  const { id, filePath, titleSan } = track;
  session.playedTracks = [{ id, filePath, titleSan }, ...(session.playedTracks || [])].slice(
    0,
    PLAYED_TRACKS_LIMIT
  );

  discardOutdatedAutoplay(session);

  try {
    if (typeof track.filePath !== 'string' || !track.filePath) {
      throw new Error('Track has no audio file');
    }
    const isWebm = track.filePath.endsWith('.webm');
    const resource = measureAudioResource(trace, () => {
      const packets =
        process.env.OPUS_PASSTHROUGH === 'true' ? openOpusStream(track.filePath) : null;
      if (packets) return createAudioResource(packets, { inputType: StreamType.Opus });
      return createAudioResource(track.filePath, {
        inputType: isWebm ? StreamType.WebmOpus : StreamType.Arbitrary
      });
    });
    const generation = session.playbackGeneration;
    watchPlayback(trace, {
      player: session.player,
      connection: session.connection,
      resource,
      isCurrent: () => session.currentTrack === track && session.playbackGeneration === generation
    });
    session.player.play(resource);
  } catch (error) {
    console.error('[Playback] Skipping a track that could not be started:', {
      guildId,
      trackId: track.id ?? null,
      errorName: error?.name,
      errorMessage: error?.message
    });
    trace.finish('failure', { reason: 'playback-start-failed' });
    recordPlaybackEnd(session, 'error');
    dropUnplayableTrack(session, track);
    // Autoplay continues from the last song that was heard.
    session.lastAutoplayReferenceTrack = previousReference;
    return startNextTrack(guildId);
  }
  recordPlaybackStart(session, track);

  const { startPlayerUi } = require('../services/playerUiService');
  startPlayerUi(session, channel).catch(() => {});
  if (session.lyricsEnabled) startLyricsWorker(session, trace);
  else trace.skip('lyrics', 'disabled');
}

function destroyAllConnections() {
  for (const [, session] of sessions.entries()) {
    recordPlaybackEnd(session, 'shutdown');
    cancelQueuedTraces(session.queue, 'shutdown');
    cancelAutoplay(session, 'shutdown');
    clearIdleDisconnectTimer(session);
    session.lyricsEnabled = false;
    stopLyricsWorker(session);
    require('../services/playerUiService').stopPlayerUiUpdater(session);

    try {
      session.connection?.destroy();
    } catch {
      // Shutdown should continue when a connection is already closed.
    }
  }

  sessions.clear();
}

module.exports = {
  sessions,
  userDefaultVC,
  ensureSession,
  playNext,
  destroyAllConnections,
  clearIdleDisconnectTimer,
  disconnectIfChannelEmpty,
  retainPlayerUiState,
  getRetainedPlayerUiState
};
