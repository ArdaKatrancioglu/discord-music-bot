const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const { NOOP_TRACE, PlayTrace } = require('../src/services/perfService');
const { observeYtDlp } = require('../src/core/ytDlpTiming');

// Replays recorded yt-dlp output against a controlled clock.
function replay(kind, events) {
  const clock = { time: 0 };
  const lines = [];
  const trace = new PlayTrace({
    receivedAt: 0,
    now: () => clock.time,
    write: (line) => lines.push(line)
  });
  const proc = new EventEmitter();
  proc.pid = 1;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  assert.equal(
    observeYtDlp(trace, { process: kind, attempt: 2 }, () => proc),
    proc
  );
  for (const [time, target, value] of events) {
    clock.time = time;
    if (target === 'exit' || target === 'close') proc.emit(target, value, null);
    else proc[target].emit('data', Buffer.from(value));
  }
  return {
    lines,
    find: (stage) => lines.filter((line) => line.split(/\s+/)[1] === stage)
  };
}

const SIGNED = 'https://r1.googlevideo.example/videoplayback?sig=SECRET&pot=TOKEN';
const prelude = [
  [100, 'stderr', '[debug] Command-line config: --cookies /app/cookies.txt\n'],
  [900, 'stdout', `[youtube] Extracting URL: ${SIGNED}\n`],
  [900, 'stdout', '[youtube] aaaaaaaaaaa: Downloading webpage\n'],
  [1500, 'stdout', '[youtube] aaaaaaaaaaa: Downloading android vr player API JSON\n'],
  [
    1900,
    'stdout',
    '[youtube] [pot:bgutil:http] aaaaaaaaaaa: Generating a gvs PO Token for web client\n'
  ],
  [2400, 'stderr', '[debug] [youtube] aaaaaaaaaaa: Retrieved a gvs PO Token: TOKEN\n'],
  [2900, 'stderr', '[debug] Formats sorted by: hasvid, ie_pref\n'],
  [2901, 'stdout', '[info] Testing format 251\n'],
  // A format test prints progress that must not count as the transfer.
  [3300, 'stdout', '[download] Destination: /tmp/x.tmp\n[download]   0.1% of    3.45MiB at  1'],
  [
    3301,
    'stdout',
    '.00KiB/s ETA 00:01\n[download] 100% of   10.00KiB in 00:00:00 at 161.35KiB/s\n'
  ],
  [3400, 'stdout', '[info] aaaaaaaaaaa: Downloading 1 format(s): 251\n']
];

test('download output is split into observable stages without leaking output contents', () => {
  const { lines, find } = replay('download', [
    ...prelude,
    [3401, 'stderr', `[debug] Invoking http downloader on "${SIGNED}"\n`],
    [3900, 'stdout', '[download] Destination: /m/a.webm\n[download]   0.0% of    3.45MiB at'],
    [3950, 'stdout', '  Unknown B/s ETA Unknown\n'],
    [4500, 'stdout', `[download] Got error: ${SIGNED}. Retrying (1/3)...\n`],
    [6000, 'stdout', '[download] 100% of    3.45MiB in 00:00:02 at 1.72MiB/s\n'],
    [6200, 'exit', 0],
    [6210, 'close', 0]
  ]);
  const expect = (stage, pattern, index = 0) => assert.match(find(stage)[index], pattern);
  expect('process_spawn', /status=ok process=download attempt=2/);
  expect('process_first_output', / 100\.0 ms {2}elapsed=100\.0ms .*stream=stderr/);
  expect('process_startup', / 900\.0 ms {2}elapsed=900\.0ms/);
  expect('remote_prepare', / 2000\.0 ms {2}elapsed=2900\.0ms/);
  expect('remote_request', / 600\.0 ms .*step=Downloading-webpage/);
  expect('remote_request', / 400\.0 ms .*step=Downloading-android-vr-player-API-JSON/, 1);
  expect('remote_request', / 1000\.0 ms .*provider=pot:bgutil:http step=Generating/, 2);
  expect('format_test', / 499\.0 ms .*format=251/);
  expect('format_resolution', / 500\.0 ms {2}elapsed=3400\.0ms .*format=251/);
  expect('transfer_wait', / 550\.0 ms {2}elapsed=3950\.0ms .*downloader=http/);
  expect(
    'transfer',
    / 2050\.0 ms {2}elapsed=6000\.0ms .*retries=1 .*reported_size=3\.45MiB reported_time=00:00:02 reported_speed=1\.72MiBps/
  );
  expect('post_processing', /status=skipped reason=none-reported/);
  expect('filesystem', /status=unavailable reason=not-reported .*op=process-internal/);
  expect('process_exit', / 200\.0 ms {2}elapsed=6200\.0ms/);
  expect('process_cleanup', / 10\.0 ms {2}elapsed=6210\.0ms/);
  expect('process_total', / 6210\.0 ms .*status=ok .*exit_code=0/);
  for (const stage of ['transfer', 'transfer_wait', 'format_resolution', 'process_total']) {
    assert.equal(find(stage).length, 1);
  }
  assert.ok(lines.every((line) => line.startsWith(lines[0].slice(0, 20))));
  assert.doesNotMatch(lines.join('\n'), /SECRET|TOKEN|googlevideo|cookies\.txt|http:\/|https:/);
});

test('a wait required by an ad is separated from the network', () => {
  const { lines, find } = replay('download', [
    ...prelude.slice(0, 4),
    [1700, 'stderr', '[debug] [youtube] aaaaaaaaaaa: Detected a 15s ad skippable after 5s for tv\n'],
    ...prelude.slice(4),
    [3401, 'stderr', `[debug] Invoking http downloader on "${SIGNED}&c=TVHTML5&n=1"\n`],
    [3410, 'stdout', '[download] Sleeping 5.00 seconds as required by the site...\n'],
    [8700, 'stdout', '[download] Destination: /m/a.webm\n[download]   0.0% of    3.45MiB at 1\n'],
    [9000, 'stdout', '[download] 100% of    3.45MiB in 00:00:01 at 1.72MiB/s\n'],
    [9010, 'exit', 0],
    [9010, 'close', 0]
  ]);
  assert.match(find('ad_detected')[0], /client=tv ad_seconds=15 skippable_after=5/);
  assert.match(
    find('required_wait')[0],
    / 5000\.0 ms {2}elapsed=8410\.0ms .*reason=ad client=TVHTML5/
  );
  assert.match(
    find('transfer_wait')[0],
    / 5300\.0 ms .*client=TVHTML5 required_wait_ms=5000 network_ms=290/
  );
  assert.doesNotMatch(lines.join('\n'), /SECRET|TOKEN|googlevideo/);
});

test('downloaders without progress mark the first byte unavailable and post-processing is timed', () => {
  const { find } = replay('download', [
    ...prelude,
    [3401, 'stderr', '[debug] Invoking aria2c downloader on "x"\n'],
    [5400, 'stdout', '[download] 100% of    3.45MiB in 00:00:01 at 1.72MiB/s\n'],
    [5500, 'stdout', '[FixupM4a] Correcting container of "/m/a.m4a"\n'],
    [5900, 'exit', 0],
    [5900, 'close', 0]
  ]);
  assert.match(find('transfer_wait')[0], /status=unavailable reason=no-progress-output/);
  assert.match(find('transfer')[0], / 2000\.0 ms .*downloader=aria2c .*includes_wait=true/);
  assert.match(find('post_processing')[0], / 400\.0 ms .*step=FixupM4a includes_exit=true/);
  assert.match(find('process_exit')[0], /status=unavailable/);
});

test('a failing download attributes the time to the stage it failed in', () => {
  const { find } = replay('download', [
    ...prelude,
    [4000, 'stderr', 'ERROR: unable to download video data: HTTP Error 403: Forbidden\n'],
    [4100, 'exit', 1],
    [4100, 'close', 1]
  ]);
  assert.match(find('transfer_wait')[0], / 700\.0 ms .*status=failed/);
  assert.match(find('transfer')[0], /status=skipped reason=not-reached/);
  assert.match(find('process_exit')[0], / 100\.0 ms .*status=failed/);
  assert.match(find('process_total')[0], / 4100\.0 ms .*status=failed .*exit_code=1/);
});

test('metadata marks its silent internal stages unavailable instead of estimating them', () => {
  const { find } = replay('metadata', [
    [3000, 'stdout', '{"id":"a",'],
    [3050, 'stdout', '"title":"[youtube] Extracting URL: x"}\n'],
    [3100, 'exit', 0],
    [3105, 'close', 0]
  ]);
  assert.match(find('process_first_output')[0], / 3000\.0 ms .*process=metadata .*stream=stdout/);
  assert.match(find('process_result')[0], / 3000\.0 ms {2}elapsed=3000\.0ms/);
  for (const stage of ['process_startup', 'remote_prepare', 'format_resolution']) {
    assert.match(find(stage)[0], / - {2}.*status=unavailable reason=no-progress-output/);
  }
  assert.match(find('transfer')[0], /status=skipped reason=metadata-only/);
  assert.match(find('process_exit')[0], / 50\.0 ms/);
});

test('real processes keep their output and errors, and are untouched when disabled', async () => {
  const lines = [];
  const trace = new PlayTrace({ write: (line) => lines.push(line) });
  const missing = observeYtDlp(trace, { process: 'metadata', attempt: 1 }, () =>
    spawn('/nonexistent/yt-dlp')
  );
  const error = await new Promise((resolve) => missing.on('error', resolve));
  assert.equal(error.code, 'ENOENT');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(lines[0], /process_spawn .*status=failed/);
  assert.equal(lines.filter((line) => / process_total /.test(line)).length, 1);

  const child = observeYtDlp(trace, { process: 'download', attempt: 1 }, () =>
    spawn(process.execPath, ['-e', 'console.log("[youtube] Extracting URL: x")'])
  );
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  await new Promise((resolve) => child.on('close', resolve));
  assert.equal(output, '[youtube] Extracting URL: x\n');
  assert.match(lines.at(-1), /process_total .*status=ok/);

  const plain = new EventEmitter();
  assert.equal(
    observeYtDlp(NOOP_TRACE, {}, () => plain),
    plain
  );
  assert.deepEqual(plain.eventNames(), []);
});
