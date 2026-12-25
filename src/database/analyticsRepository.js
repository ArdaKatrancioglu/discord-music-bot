const RECENT_EVENT_LIMIT = 200;

// Callers group writes with transaction(); every method here is a single small statement.
class AnalyticsRepository {
  constructor(db) {
    this.db = db;
    const prepare = (sql) => db.prepare(sql);
    this.statements = {
      state: prepare('SELECT created_at, updated_at FROM analytics_state'),
      touch: prepare(
        `INSERT INTO analytics_state(id, created_at, updated_at) VALUES(1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at`
      ),
      counters: prepare('SELECT * FROM analytics_counters ORDER BY scope, name'),
      increment: prepare(
        `INSERT INTO analytics_counters(scope, name, value) VALUES(?, ?, ?)
         ON CONFLICT(scope, name) DO UPDATE SET value = value + excluded.value`
      ),
      attempts: prepare('SELECT * FROM analytics_attempts'),
      errors: prepare('SELECT * FROM analytics_attempt_errors'),
      addAttempts: prepare(
        `INSERT INTO analytics_attempts VALUES(:pipeline, :cookieMode, :strategy, :name,
           :attempts, :successes, :failures, :totalDurationMs, :totalBytes)
         ON CONFLICT(pipeline, cookie_mode, strategy) DO UPDATE SET
           name = coalesce(excluded.name, name),
           attempts = attempts + excluded.attempts,
           successes = successes + excluded.successes,
           failures = failures + excluded.failures,
           total_duration_ms = total_duration_ms + excluded.total_duration_ms,
           total_bytes = total_bytes + excluded.total_bytes`
      ),
      addError: prepare(
        `INSERT INTO analytics_attempt_errors VALUES(?, ?, ?, ?, ?)
         ON CONFLICT(pipeline, cookie_mode, strategy, classification)
         DO UPDATE SET count = count + excluded.count`
      ),
      events: prepare('SELECT at, type, details FROM analytics_events ORDER BY id'),
      addEvent: prepare('INSERT INTO analytics_events(at, type, details) VALUES(?, ?, ?)'),
      trimEvents: prepare(
        `DELETE FROM analytics_events
         WHERE id <= (SELECT id FROM analytics_events ORDER BY id DESC LIMIT 1 OFFSET ?)`
      )
    };
  }

  touch(updatedAt = new Date().toISOString(), createdAt = updatedAt) {
    this.statements.touch.run(createdAt, updatedAt);
  }

  increment(scope, name, amount = 1) {
    this.statements.increment.run(scope, String(name || 'unknown'), amount);
  }

  addAttempts(key, counter) {
    const { pipeline, cookieMode, strategy } = key;
    const { name = null, attempts, successes, failures, totalDurationMs, totalBytes } = counter;
    this.statements.addAttempts.run({
      pipeline,
      cookieMode,
      strategy,
      name,
      attempts,
      successes,
      failures,
      totalDurationMs,
      totalBytes
    });
    for (const [classification, count] of Object.entries(counter.errors || {}))
      this.statements.addError.run(pipeline, cookieMode, strategy, classification, count);
  }

  addEvent({ at, type, ...details }) {
    this.statements.addEvent.run(at, type, JSON.stringify(details));
    this.statements.trimEvents.run(RECENT_EVENT_LIMIT);
  }

  read() {
    const { state, counters, attempts, errors, events } = this.statements;
    const times = state.get();
    return {
      createdAt: times?.created_at ?? null,
      updatedAt: times?.updated_at ?? null,
      counters: counters.all(),
      attempts: attempts.all(),
      errors: errors.all(),
      events: events
        .all()
        .map(({ at, type, details }) => ({ at, type, ...JSON.parse(details) }))
    };
  }
}

module.exports = { AnalyticsRepository, RECENT_EVENT_LIMIT };
