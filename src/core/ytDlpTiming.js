const { errorMonitor } = require('events');

// Times yt-dlp from the outside, using only the output it already produces. Lines may contain
// signed URLs, so only the fixed words, counts and sizes captured below are ever passed on.
// Timestamps are taken when the bot reads the output; yt-dlp flushes after every message.

const PHASES = [
  'process_startup', // spawn until extraction starts
  'remote_prepare', // web pages, player API, tokens and JS challenges
  'format_resolution', // sorting and test downloads (--check-formats)
  'transfer_wait', // format chosen until the first media bytes, including any required wait
  'transfer',
  'post_processing'
];
const [STARTUP, REMOTE, FORMATS, WAIT, TRANSFER, POST] = PHASES.keys();

// Accepts plain words only: labels containing URLs, quotes, "=" or token values never match.
const REMOTE_STEP =
  /^(?:\[debug\] )?\[youtube[\w:]*\] (?:\[([\w:-]+)\] )?(?:[\w-]{11}: )?((?:Downloading|Generating|Solving|Fetching|Requesting) [\w .-]{1,60})$/;
const FORMAT_TEST = /^\[info\] Testing format ([\w.-]{1,30})$/;
const FORMAT_CHOSEN = /^\[info\] .*: Downloading \d+ format\(s\): ([\w.+-]{1,30})/;
const DOWNLOADER = /^\[debug\] Invoking (\w+) downloader on /;
// The player client the chosen format came from, taken from the media URL.
const MEDIA_CLIENT = /[?&]c=(\w{1,30})(?:&|"|$)/;
// Media of a client that was told to show an ad first is refused until the ad could have ended,
// so yt-dlp sleeps before it connects.
const AD = /^\[debug\] \[youtube\] [\w-]{11}: Detected an? (?:(\d+)s )?ad(?: skippable after ([\d.]+)s)? for (\w+)/;
const PREMIUM = /^\[debug\] (?:\[youtube\] )?Detected YouTube Premium subscription/;
const REQUIRED_WAIT = /^\[download\] Sleeping ([\d.]+) seconds as required by the site/;
const PROGRESS = /^\[download\] +[\d.]+(?:%|[KMGT]?i?B) /;
const TRANSFER_DONE =
  /^\[download\] +100% of +~? *([\d.]+[KMGT]?i?B) in ([\d:]+)(?: at +([\d.]+[KMGT]?i?B)\/s)?/;
const TRANSFER_RETRY = /^\[download\] Got error: .*Retrying/;
const ALREADY_DOWNLOADED = /^\[download\] .*has already been downloaded$/;
const POST_PROCESSOR = /^\[([A-Z]\w{1,30})\] /;

class YtDlpObserver {
  constructor(trace, details, startedAt) {
    this.trace = trace;
    this.details = details;
    this.startedAt = startedAt;
    this.phase = STARTUP;
    this.phaseStartedAt = startedAt;
    this.retries = 0;
    this.reported = new Set();
    this.step = null;
    this.downloader = null;
    this.client = null;
    this.requiredWait = null;
    this.lastOutputAt = null;
    this.exitedAt = null;
    this.outputBytes = 0;
    this.finished = false;
  }

  record(stage, startedAt, endedAt, details) {
    this.reported.add(stage);
    this.trace.record(
      stage,
      endedAt - startedAt,
      { status: 'ok', ...this.details, ...details },
      endedAt
    );
  }

  unavailable(stage, reason, details) {
    this.reported.add(stage);
    this.trace.unavailable(stage, reason, { ...this.details, ...details });
  }

  skip(stage, reason) {
    this.reported.add(stage);
    this.trace.skip(stage, reason, this.details);
  }

  endStep(at, status = 'ok') {
    if (!this.step) return;
    const { stage, startedAt, details } = this.step;
    this.step = null;
    this.record(stage, startedAt, at, { status, ...details });
  }

  startStep(stage, at, details) {
    this.endStep(at);
    this.step = { stage, startedAt: at, details };
  }

  // Separates yt-dlp's own sleep from the time the network needed.
  endRequiredWait(at) {
    if (!this.requiredWait) return {};
    const { startedAt, milliseconds } = this.requiredWait;
    this.requiredWait = null;
    const endedAt = Math.min(startedAt + milliseconds, at);
    this.record('required_wait', startedAt, endedAt, { reason: 'ad', client: this.client });
    return { required_wait_ms: endedAt - startedAt, network_ms: at - endedAt };
  }

  endPhase(at, details) {
    this.endStep(at, details?.status);
    if (this.phase === WAIT) details = { ...details, ...this.endRequiredWait(at) };
    this.record(PHASES[this.phase], this.phaseStartedAt, at, {
      retries: this.retries || null,
      ...details
    });
  }

  // Phases only move forward; output of stdout and stderr can arrive slightly out of order.
  enter(phase, at, details) {
    if (phase <= this.phase) return;
    if (!this.reported.has(PHASES[this.phase])) this.endPhase(at, details);
    this.phase = phase;
    this.phaseStartedAt = at;
    this.retries = 0;
  }

  readLine(line, at) {
    let match;
    if (this.phase < REMOTE && /^\[[\w:.-]+\] (?:Extracting URL: |[\w-]{11}: )/.test(line)) {
      this.enter(REMOTE, at);
    }
    if (this.phase <= FORMATS) {
      if ((match = REMOTE_STEP.exec(line))) {
        this.startStep('remote_request', at, { provider: match[1], step: match[2] });
      } else if (line.startsWith('[debug] Formats sorted by: ')) {
        this.enter(FORMATS, at);
      } else if ((match = FORMAT_TEST.exec(line))) {
        this.enter(FORMATS, at);
        this.startStep('format_test', at, { format: match[1] });
      } else if ((match = FORMAT_CHOSEN.exec(line))) {
        this.enter(WAIT, at, { format: match[1] });
      }
    }
    if (PREMIUM.test(line)) this.trace.event('premium_session', this.details);
    else if ((match = AD.exec(line))) {
      this.trace.event('ad_detected', {
        ...this.details,
        client: match[3],
        ad_seconds: match[1],
        skippable_after: match[2]
      });
    }
    if ((match = DOWNLOADER.exec(line))) {
      this.downloader = match[1];
      this.client = MEDIA_CLIENT.exec(line)?.[1] || null;
    } else if ((match = REQUIRED_WAIT.exec(line))) {
      this.requiredWait = { startedAt: at, milliseconds: Number(match[1]) * 1000 };
    }
    // Format tests print the same download progress, so ignore it until a format is chosen.
    if (this.phase < WAIT) return;

    if (TRANSFER_RETRY.test(line)) this.retries++;
    else if (ALREADY_DOWNLOADED.test(line)) {
      this.skip('transfer_wait', 'already-downloaded');
      this.skip('transfer', 'already-downloaded');
    } else if ((match = TRANSFER_DONE.exec(line))) {
      if (this.reported.has('transfer')) return;
      const details = {
        downloader: this.downloader,
        reported_size: match[1],
        reported_time: match[2],
        reported_speed: match[3] && `${match[3]}ps`
      };
      if (this.phase === WAIT) {
        // External downloaders show no progress, so the first byte cannot be observed.
        this.unavailable('transfer_wait', 'no-progress-output', this.endRequiredWait(at));
        this.phase = TRANSFER;
        details.includes_wait = true;
      }
      this.endPhase(at, details);
    } else if (PROGRESS.test(line)) {
      this.enter(TRANSFER, at, { downloader: this.downloader, client: this.client });
    } else if ((match = POST_PROCESSOR.exec(line)) && this.phase < POST) {
      this.enter(POST, at);
      this.postProcessor = match[1];
    }
  }

  readOutput(stream, chunk, at) {
    if (this.lastOutputAt === null) {
      this.record('process_first_output', this.startedAt, at, { stream });
    }
    this.lastOutputAt = at;
    if (stream === 'stdout') {
      this.firstResultAt ??= at;
      this.outputBytes += Buffer.byteLength(chunk);
    }
  }

  finish(closedAt, code, signal) {
    if (this.finished) return;
    this.finished = true;
    const ok = code === 0;
    const status = ok ? 'ok' : 'failed';
    const exitedAt = this.exitedAt ?? closedAt;
    const isDownload = this.details.process === 'download';

    if (this.lastOutputAt === null) this.unavailable('process_first_output', 'no-output');
    if (isDownload) {
      if (!this.reported.has(PHASES[this.phase])) {
        const endedAt = Math.max(exitedAt, this.phaseStartedAt);
        this.endPhase(
          endedAt,
          this.phase === POST
            ? { status, step: this.postProcessor, includes_exit: true }
            : { status, ended_by: 'process-exit' }
        );
      }
      for (const stage of PHASES) {
        if (this.reported.has(stage)) continue;
        if (!ok) this.skip(stage, 'not-reached');
        else if (stage === 'post_processing') this.skip(stage, 'none-reported');
        else this.unavailable(stage, 'not-reported');
      }
    } else {
      // --dump-json silences progress messages; the result is the only output.
      for (const stage of ['process_startup', 'remote_prepare', 'format_resolution']) {
        this.unavailable(stage, 'no-progress-output');
      }
      for (const stage of ['transfer_wait', 'transfer', 'post_processing']) {
        this.skip(stage, 'metadata-only');
      }
      if (this.firstResultAt === undefined) this.unavailable('process_result', 'no-output');
      else {
        this.record('process_result', this.startedAt, this.firstResultAt, {
          until: 'first-result-output'
        });
      }
    }
    this.unavailable('filesystem', 'not-reported', { op: 'process-internal' });

    if (this.phase === POST) this.unavailable('process_exit', 'included-in-post-processing');
    else if (this.lastOutputAt === null) this.unavailable('process_exit', 'no-output');
    else {
      // Buffered output can still be read after the process has exited.
      this.record('process_exit', Math.min(this.lastOutputAt, exitedAt), exitedAt, { status });
    }
    if (this.exitedAt === null) this.unavailable('process_cleanup', 'no-exit-event');
    else this.record('process_cleanup', exitedAt, closedAt);
    this.record('process_total', this.startedAt, closedAt, {
      status,
      exit_code: code,
      signal,
      stdout_bytes: this.outputBytes
    });
  }
}

// `spawnProcess` must return the yt-dlp child process; its behavior is left untouched.
function observeYtDlp(trace, details, spawnProcess) {
  if (!trace.enabled) return spawnProcess();
  const startedAt = trace.now();
  const proc = trace.measure(
    'process_spawn',
    spawnProcess,
    (child) => ({ status: child.pid ? 'ok' : 'failed' }),
    details
  );
  const observer = new YtDlpObserver(trace, details, startedAt);

  for (const stream of ['stdout', 'stderr']) {
    let partial = '';
    proc[stream].on('data', (chunk) => {
      const at = trace.now();
      observer.readOutput(stream, chunk, at);
      // Metadata output is one large JSON document without progress messages.
      if (details.process !== 'download') return;
      const lines = (partial + chunk).split(/\r?\n/);
      partial = lines.pop();
      for (const line of lines) observer.readLine(line, at);
    });
  }
  proc.on('exit', () => {
    observer.exitedAt = trace.now();
  });
  // Unlike an 'error' listener, errorMonitor does not count as handling the error.
  proc.on(errorMonitor, () => {
    if (!proc.pid) observer.finish(trace.now(), null, null);
  });
  proc.on('close', (code, signal) => observer.finish(trace.now(), code, signal));
  return proc;
}

module.exports = { observeYtDlp };
