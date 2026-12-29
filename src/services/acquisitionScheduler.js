// Decides when background acquisitions may start. One instance serves every download request, so
// the limits hold for the whole bot. It does not know how a track is acquired.
//
// - At most `concurrency` tasks run, and two starts are at least `minIntervalMs` apart.
// - Playback downloads do not wait here. While they run, they take places from this queue.
// - The same key is acquired once, however many requests wait for it.
// - Requests take turns, so a long playlist does not hold up a single song.
// - A rate limit pauses every start until the provider's own deadline or a growing delay is over.
const { performance } = require('perf_hooks');

class AcquisitionCancelled extends Error {
  constructor() {
    super('The acquisition was cancelled.');
    this.name = 'AcquisitionCancelled';
    this.cancelled = true;
  }
}

class ProviderPaused extends Error {
  constructor() {
    super('The provider limits requests for longer than this request may wait.');
    this.name = 'ProviderPaused';
    this.classification = 'rate-limited';
  }
}

class AcquisitionScheduler {
  constructor({
    concurrency = 2,
    minIntervalMs = 500,
    maxRetries = 3,
    retryBaseMs = 2000,
    rateLimitBaseMs = 15_000,
    maxDelayMs = 120_000,
    maxPauseMs = 300_000,
    // { kind: 'permanent' | 'transient' | 'rate-limited', retryAfterMs? }
    classify = () => ({ kind: 'permanent' }),
    foregroundCount = () => 0,
    now = () => performance.now(),
    random = Math.random
  } = {}) {
    Object.assign(this, {
      concurrency,
      minIntervalMs,
      maxRetries,
      retryBaseMs,
      rateLimitBaseMs,
      maxDelayMs,
      maxPauseMs,
      classify,
      foregroundCount,
      now,
      random
    });
    this.entries = new Map(); // key -> entry, from the first request until it is settled
    this.queue = [];
    this.active = 0;
    this.peakActive = 0;
    this.lastStart = -Infinity;
    this.pausedUntil = -Infinity;
    this.lastLimitAt = -Infinity;
    this.limitStreak = 0;
    this.groupTurns = new Map(); // group -> number of its latest start
    this.turn = 0;
    this.timer = null;
  }

  // Resolves to { value, shared, queueWaitMs, durationMs, retries, rateLimits }. A failure rejects
  // with the task's own error; onSettled receives the same numbers in every case. `group` is the
  // request the task belongs to.
  run(key, task, { group = key, signal, onStart, onSettled } = {}) {
    if (signal?.aborted) return Promise.reject(new AcquisitionCancelled());
    if (this.pausedUntil - this.now() > this.maxPauseMs) return Promise.reject(new ProviderPaused());
    let entry = this.entries.get(key);
    const shared = Boolean(entry);
    if (!entry) {
      entry = {
        key,
        task,
        group,
        waiters: new Set(),
        running: false,
        waitingSince: this.now(),
        notBefore: -Infinity,
        stats: { queueWaitMs: 0, durationMs: 0, retries: 0, rateLimits: 0 }
      };
      this.entries.set(key, entry);
      this.queue.push(entry);
    }
    const result = new Promise((resolve, reject) => {
      const waiter = {
        onStart,
        settle: (error, value) => {
          signal?.removeEventListener('abort', cancel);
          onSettled?.({ shared, ...entry.stats });
          if (error) reject(error);
          else resolve({ value, shared, ...entry.stats });
        }
      };
      const cancel = () => {
        entry.waiters.delete(waiter);
        waiter.settle(new AcquisitionCancelled());
        // Nobody needs it any more. A task that already runs ends on its own.
        if (!entry.waiters.size && !entry.running) this.remove(entry);
      };
      signal?.addEventListener('abort', cancel, { once: true });
      entry.waiters.add(waiter);
    });
    this.pump();
    return result;
  }

  remove(entry) {
    this.queue = this.queue.filter((other) => other !== entry);
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    if (![...this.entries.values()].some(({ group }) => group === entry.group))
      this.groupTurns.delete(entry.group);
  }

  settle(entry, error, value) {
    this.remove(entry);
    for (const waiter of entry.waiters) waiter.settle(error, value);
  }

  // The first waiting entry of the request whose turn was longest ago.
  nextEntry(now) {
    let best = null;
    let bestTurn = Infinity;
    for (const entry of this.queue) {
      const turn = this.groupTurns.get(entry.group) ?? -1;
      if (entry.notBefore <= now && turn < bestTurn) [best, bestTurn] = [entry, turn];
    }
    return best;
  }

  // Starts whatever may start now. Called again when anything it depends on changes.
  pump() {
    clearTimeout(this.timer);
    this.timer = null;
    while (this.queue.length && this.active + this.foregroundCount() < this.concurrency) {
      const now = this.now();
      const entry = this.nextEntry(now);
      const earliest = Math.max(
        this.pausedUntil,
        this.lastStart + this.minIntervalMs,
        entry ? now : Math.min(...this.queue.map(({ notBefore }) => notBefore))
      );
      if (earliest > now) {
        // Deliberately not unref'd: somebody is waiting for these tasks.
        this.timer = setTimeout(() => this.pump(), Math.min(earliest - now + 1, 2 ** 31 - 1));
        return;
      }
      this.start(entry, now);
    }
  }

  async start(entry, startedAt) {
    this.queue.splice(this.queue.indexOf(entry), 1);
    this.groupTurns.set(entry.group, this.turn++);
    this.lastStart = startedAt;
    this.active++;
    this.peakActive = Math.max(this.peakActive, this.active);
    entry.running = true;
    entry.stats.queueWaitMs += startedAt - entry.waitingSince;
    for (const waiter of entry.waiters) waiter.onStart?.();
    let failure = null;
    let value;
    try {
      value = await entry.task();
    } catch (error) {
      failure = { error };
    }
    this.active--;
    entry.running = false;
    entry.stats.durationMs += this.now() - startedAt;
    if (failure) this.handleFailure(entry, failure.error, startedAt);
    else {
      this.limitStreak = 0;
      this.settle(entry, null, value);
    }
    this.pump();
  }

  // Doubles per attempt up to a maximum. The random half keeps retries from coinciding.
  delay(baseMs, attempt) {
    const full = Math.min(this.maxDelayMs, baseMs * 2 ** attempt);
    return full / 2 + (full / 2) * this.random();
  }

  handleFailure(entry, error, startedAt) {
    const { kind, retryAfterMs = 0 } = this.classify(error);
    const now = this.now();
    if (kind === 'rate-limited') {
      entry.stats.rateLimits++;
      // Tasks that ran side by side meet the same limit; together they count once.
      if (startedAt >= this.lastLimitAt) this.limitStreak++;
      this.lastLimitAt = now;
      const pause = Math.max(
        retryAfterMs,
        this.delay(this.rateLimitBaseMs, Math.max(0, this.limitStreak - 1))
      );
      this.pausedUntil = Math.max(this.pausedUntil, now + pause);
      if (this.pausedUntil - now > this.maxPauseMs || this.limitStreak > this.maxRetries) {
        // Waiting longer would only add requests while the provider refuses them.
        this.settle(entry, error);
        for (const waiting of [...this.queue]) this.settle(waiting, new ProviderPaused());
        return;
      }
    } else if (kind !== 'transient') {
      this.settle(entry, error);
      return;
    }
    if (entry.stats.retries >= this.maxRetries) {
      this.settle(entry, error);
      return;
    }
    if (!entry.waiters.size) {
      this.remove(entry);
      return;
    }
    if (kind === 'transient')
      entry.notBefore = now + Math.max(retryAfterMs, this.delay(this.retryBaseMs, entry.stats.retries));
    entry.stats.retries++;
    entry.waitingSince = now;
    this.queue.unshift(entry);
  }
}

module.exports = { AcquisitionCancelled, AcquisitionScheduler, ProviderPaused };
