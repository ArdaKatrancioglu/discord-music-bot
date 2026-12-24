const { randomBytes } = require('crypto');
const diagnosticsChannel = require('diagnostics_channel');
const { latencyMonitor } = require('./latencyService');

// Request-scoped timing logs. Overlapping stages are expected, so every line carries both its own
// duration and the time elapsed since the command was received (start = elapsed - duration).
// Only pass ids, counts, flags and classifications as details, never URLs, headers or raw errors.

const noop = () => {};

const NOOP_TRACE = Object.freeze({
  enabled: false,
  event: noop,
  start: () => noop,
  record: noop,
  skip: noop,
  unavailable: noop,
  measure: (_stage, operation) => operation(),
  setCacheHit: noop,
  setTrack: noop,
  markQueued: noop,
  markDequeued: noop,
  finish: noop,
  abort: noop,
  cancelQueued: noop,
  background: () => NOOP_TRACE
});

function formatMs(value) {
  return Math.max(0, value).toFixed(1);
}

function formatValue(value) {
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : value.toFixed(1);
  if (typeof value === 'boolean') return String(value);
  return String(value)
    .replace(/[^\p{L}\p{N}._:+-]+/gu, '-')
    .slice(0, 64);
}

function formatDetails(details) {
  return Object.entries(details)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => ` ${key}=${formatValue(value)}`)
    .join('');
}

// Error messages can contain URLs or process output; expose only their type or code.
function describeError(error) {
  return {
    status: error?.name === 'AbortError' ? 'cancelled' : 'failed',
    error:
      error?.classification ||
      error?.cause?.code ||
      (error?.name !== 'Error' && error?.name) ||
      error?.code ||
      'unknown'
  };
}

class PlayTrace {
  constructor({
    receivedAt,
    now = () => latencyMonitor.now(),
    write = (line) => console.log(line)
  } = {}) {
    this.enabled = true;
    this.id = `req-${randomBytes(4).toString('hex')}`;
    this.now = now;
    this.write = write;
    this.receivedAt = receivedAt ?? now();
    this.trackId = null;
    this.cacheHit = null;
    this.queuedAt = null;
    this.immediate = null;
    this.queueWaitMs = null;
    this.finished = false;
  }

  log(stage, durationText, details, endedAt = this.now()) {
    const elapsed = formatMs(endedAt - this.receivedAt);
    this.write(
      `[PERF][${this.id}] ${stage.padEnd(25)}${durationText.padStart(12)}  elapsed=${elapsed}ms` +
        formatDetails({ ...details, ...this.extra, track: this.trackId })
    );
  }

  // The same request, for work that playback does not wait for.
  background() {
    const child = Object.create(this);
    child.extra = { background: true };
    return child;
  }

  event(stage, details) {
    this.log(stage, '-', details);
  }

  record(stage, durationMs, details, endedAt) {
    this.log(stage, `${formatMs(durationMs)} ms`, { status: 'ok', ...details }, endedAt);
  }

  // The stage may have happened, but nothing observable reveals its duration.
  unavailable(stage, reason, details) {
    this.log(stage, '-', { status: 'unavailable', reason, ...details });
  }

  skip(stages, reason, details) {
    for (const stage of [].concat(stages)) {
      this.log(stage, '-', { status: 'skipped', reason, ...details });
    }
  }

  // Returns an idempotent function that ends the stage.
  start(stage, details) {
    const startedAt = this.now();
    let ended = false;
    return (result) => {
      if (ended) return;
      ended = true;
      this.record(stage, this.now() - startedAt, { ...details, ...result });
    };
  }

  // Times a sync or async operation without changing its result or error.
  measure(stage, operation, describe, details) {
    const end = this.start(stage, details);
    const succeed = (value) => {
      end(describe?.(value));
      return value;
    };
    const fail = (error) => {
      end(describeError(error));
      throw error;
    };
    let result;
    try {
      result = operation();
    } catch (error) {
      return fail(error);
    }
    return typeof result?.then === 'function' ? result.then(succeed, fail) : succeed(result);
  }

  setCacheHit(hit) {
    this.cacheHit = hit;
  }

  setTrack(track) {
    this.trackId = track?.id || track?.titleSan || null;
  }

  markQueued(immediate) {
    this.queuedAt = this.now();
    this.immediate = immediate;
  }

  markDequeued() {
    if (this.immediate) {
      this.skip('queue_wait', 'immediate-playback');
      return;
    }
    this.queueWaitMs = this.now() - this.queuedAt;
    this.record('queue_wait', this.queueWaitMs);
  }

  finish(outcome, details) {
    if (this.finished) return;
    this.finished = true;
    const total = this.now() - this.receivedAt;
    const waited = this.queueWaitMs !== null;
    this.write(
      `[PERF][${this.id}] SUMMARY total=${formatMs(total)}ms outcome=${outcome}` +
        ` cache_hit=${this.cacheHit ?? 'unknown'}` +
        (this.immediate === null ? '' : ` playback=${this.immediate ? 'immediate' : 'queued'}`) +
        (waited
          ? ` queue_wait=${formatMs(this.queueWaitMs)}ms` +
            ` total_without_queue_wait=${formatMs(total - this.queueWaitMs)}ms`
          : '') +
        formatDetails({ ...details, track: this.trackId })
    );
  }

  // An unexpected error ends the request, unless playback already owns the track.
  abort(reason) {
    if (this.queuedAt === null) this.finish('failure', { reason });
  }

  cancelQueued(reason) {
    if (this.finished) return;
    this.queueWaitMs = this.now() - this.queuedAt;
    this.record('queue_wait', this.queueWaitMs, { status: 'cancelled', reason });
    this.finish('cancelled', { reason });
  }
}

function createTrace(options) {
  return process.env.PERF_LOGGING === 'true' ? new PlayTrace(options) : NOOP_TRACE;
}

// Queued track objects lead back to their request without adding fields to the track itself.
const tracesByTrack = new WeakMap();

function attachTrace(track, trace) {
  if (!trace.enabled) return;
  trace.setTrack(track);
  tracesByTrack.set(track, trace);
}

function traceFor(track) {
  return tracesByTrack.get(track) || NOOP_TRACE;
}

// A trace describes only the first playback; loop replays are not part of the request.
function takeTrace(track) {
  const trace = traceFor(track);
  tracesByTrack.delete(track);
  return trace;
}

function cancelQueuedTraces(tracks, reason) {
  for (const track of tracks || []) takeTrace(track).cancelQueued(reason);
}

// One listener per connection, however many requests are waiting for it.
const voiceWaiters = new WeakMap();

function watchVoiceReady(trace, connection) {
  if (!trace.enabled) return;
  if (connection.state.status === 'ready') {
    trace.skip('voice_ready', 'already-ready');
    return;
  }
  const end = trace.start('voice_ready');
  let waiters = voiceWaiters.get(connection);
  if (!waiters) {
    waiters = [];
    voiceWaiters.set(connection, waiters);
    const onStateChange = (_oldState, { status }) => {
      if (status !== 'ready' && status !== 'destroyed') return;
      connection.off('stateChange', onStateChange);
      voiceWaiters.delete(connection);
      for (const notify of waiters) notify(status);
    };
    connection.on('stateChange', onStateChange);
  }
  waiters.push((status) =>
    end(status === 'ready' ? {} : { status: 'cancelled', reason: 'connection-destroyed' })
  );
}

function measureAudioResource(trace, createResource) {
  if (!trace.enabled) return createResource();
  // The voice library does not expose its FFmpeg process. Node announces new child processes
  // synchronously, so anything seen while the resource is being created belongs to it.
  let ffmpeg = null;
  const onChildProcess = ({ process: child }) => {
    ffmpeg ||= { child, startedAt: trace.now() };
  };
  diagnosticsChannel.subscribe('child_process', onChildProcess);
  try {
    return trace.measure('audio_resource_create', () => {
      const resource = createResource();
      if (ffmpeg) {
        trace.record('ffmpeg_init', trace.now() - ffmpeg.startedAt, {
          status: ffmpeg.child.pid ? 'ok' : 'failed'
        });
      } else {
        trace.skip('ffmpeg_init', 'no-process-created');
      }
      return resource;
    });
  } catch (error) {
    trace.finish('failure', { reason: 'audio-resource-failed' });
    throw error;
  } finally {
    diagnosticsChannel.unsubscribe('child_process', onChildProcess);
  }
}

// Call immediately before player.play(resource).
function watchPlayback(trace, { player, connection, resource, isCurrent }) {
  if (!trace.enabled) return;
  const endPlaying = trace.start('player_playing');
  let endVoiceWait = null;

  const stop = () => {
    player.off('stateChange', check);
    connection?.off('stateChange', check);
  };
  // Playing into a ready connection is the closest the server can observe to audible playback.
  const reportFirstAudio = () =>
    trace.record('first_audio', trace.now() - trace.receivedAt - (trace.queueWaitMs || 0), {
      excludes_queue_wait: trace.queueWaitMs === null ? null : true
    });
  function check() {
    const { state } = player;
    const current = isCurrent();
    if (state.resource !== resource || !current) {
      stop();
      const status = current ? 'failed' : 'cancelled';
      (endVoiceWait || endPlaying)({ status });
      trace.finish(current ? 'failure' : 'cancelled', { reason: 'ended-before-playing' });
      return;
    }
    if (state.status !== 'playing') return;

    const voiceReady = connection?.state.status === 'ready';
    if (!endVoiceWait) {
      endPlaying({ voice_ready: voiceReady });
      trace.finish('playing', { voice_ready: voiceReady });
      // The player reports Playing once audio is decoded, even without a usable connection. It
      // then auto-pauses, so also report when it is playing into a ready connection.
      if (voiceReady) reportFirstAudio();
      if (!voiceReady && connection) {
        endVoiceWait = trace.start('playing_voice_wait');
        connection.on('stateChange', check);
        return;
      }
    } else if (voiceReady) {
      endVoiceWait();
      reportFirstAudio();
    } else {
      return;
    }
    stop();
  }
  player.on('stateChange', check);
}

module.exports = {
  NOOP_TRACE,
  PlayTrace,
  attachTrace,
  cancelQueuedTraces,
  createTrace,
  describeError,
  measureAudioResource,
  takeTrace,
  traceFor,
  watchPlayback,
  watchVoiceReady
};
