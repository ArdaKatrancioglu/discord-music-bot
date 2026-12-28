// sessionControlService.js

const { cancelAutoplay } = require('./autoplaySchedulerService');
const { clearIdleDisconnectTimer } = require('../core/sessionManager');
const { stopLyricsWorker, wakeLyricsWorker } = require('./lyricsService');
const { recordPlaybackEnd } = require('./analyticsService');
const { cancelQueuedTraces } = require('./perfService');
const { formatTrackLinks } = require('../utils/discordText');

function pauseSession(session) {
  clearIdleDisconnectTimer(session);
  if (session.player.pause()) {
    session.isPaused = true;
    session.pausedAt = Date.now();
    wakeLyricsWorker(session);
    require('./playerUiService')
      .requestPlayerUpdate(session, { force: true })
      .catch(() => {});
  }
}

function resumeSession(session) {
  clearIdleDisconnectTimer(session);
  try {
    if (session.player.unpause()) {
      if (session.pausedAt) session.pausedDurationMs += Date.now() - session.pausedAt;
      session.pausedAt = null;
      session.isPaused = false;
      wakeLyricsWorker(session);
      require('./playerUiService')
        .requestPlayerUpdate(session, { force: true })
        .catch(() => {});
    }
  } catch {
    // Ignore voice state races while resuming.
  }
}

function stopSession(session) {
  recordPlaybackEnd(session, 'stopped');
  cancelAutoplay(session, 'stopped');
  clearIdleDisconnectTimer(session);
  stopLyricsWorker(session);
  cancelQueuedTraces(session.queue, 'session-stopped');
  session.queue = [];

  session.repeatCache = false;
  session.cachePool = [];
  session.unplayableTracks = [];

  session.looping = false;
  session.loopCount = 0;
  session.loopQueue = [];
  session.loopIndex = 0;
  session.downloadGeneration++;

  session.autoplay = false;
  session.autoplayInProgress = false;
  session.lastAutoplayReferenceTrack = null;
  session.trackStartedAt = null;
  session.pausedAt = null;
  session.pausedDurationMs = 0;
  session.playbackGeneration++;

  try {
    session.player.stop();
  } catch {
    // The player may already be stopped.
  }

  session.currentTrack = null;
  session.isPaused = false;
  require('./playerUiService').stopPlayerUiUpdater(session);
  require('./playerUiService')
    .requestPlayerUpdate(session, { force: true, stopped: true })
    .catch(() => {});
}

function skipSession(session) {
  if (!session.currentTrack) return null;

  const skippedTitle = formatTrackLinks(session.currentTrack);
  recordPlaybackEnd(session, 'skipped');
  clearIdleDisconnectTimer(session);
  stopLyricsWorker(session);

  try {
    session.player.unpause();
  } catch {
    // Continue the skip even if the player cannot be unpaused first.
  }
  session.isPaused = false;
  session.pausedAt = null;
  session.pausedDurationMs = 0;
  session.looping = false;

  session.currentTrack = null;
  session.player.stop();

  return skippedTitle;
}

module.exports = {
  pauseSession,
  resumeSession,
  stopSession,
  skipSession
};
