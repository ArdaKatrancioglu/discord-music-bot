const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');

// The real download service with yt-dlp replaced. Each entry answers one run, in order.
let answers = [];
let runs = [];
childProcess.spawn = (_binary, args) => {
  const account = args.includes('--cookies');
  const url = args.find((arg) => arg.startsWith('https://www.youtube.com/'));
  runs.push({ account, format: args[args.indexOf('-f') + 1], url, args });
  const answer = answers.shift() || {};
  const proc = new EventEmitter();
  proc.pid = 1;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  setImmediate(() => {
    if (!answer.error) {
      const file = args[args.indexOf('-o') + 1].replace('%(ext)s', 'webm');
      fs.writeFileSync(file, 'audio');
    }
    proc.stdout.emit('data', answer.stdout || '[info] x: Downloading 1 format(s): 251\n');
    const error = answer.error ? `ERROR: ${answer.error}\n` : '';
    proc.stderr.emit('data', `${answer.stderr || ''}${error}`);
    proc.emit('close', answer.error ? 1 : 0);
  });
  return proc;
};

const { downloadTrack } = require('../src/services/downloadService');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'download-auth-'));
const projectDirectory = process.cwd();
process.chdir(directory);
test.after(() => {
  process.chdir(projectDirectory);
  delete process.env.USE_COOKIES;
  fs.rmSync(directory, { recursive: true, force: true });
});

const FUTURE = Math.floor(Date.now() / 1000) + 86400;
let account = 0;
// Every sign-in is a different one unless a test reuses the returned text.
function writeCookies({ names = ['LOGIN_INFO', 'SAPISID'], expires = FUTURE } = {}) {
  account++;
  const text = names
    .map((name) => `#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t${expires}\t${name}\tSECRET${account}`)
    .join('\n');
  fs.writeFileSync('cookies.txt', `# Netscape HTTP Cookie File\n${text}\n`);
}

let logs;
test.beforeEach((t) => {
  answers = [];
  runs = [];
  logs = [];
  for (const method of ['log', 'warn', 'error'])
    t.mock.method(console, method, (...args) => logs.push(args.join(' ')));
  fs.rmSync('cookies.txt', { force: true });
});
test.afterEach(() => assert.doesNotMatch(logs.join('\n'), /SECRET/));

let number = 0;
async function download() {
  const id = `authtest${String(++number).padStart(3, '0')}`;
  const url = `https://www.youtube.com/watch?v=${id}`;
  runs = [];
  const result = await downloadTrack({
    id,
    titleSan: 'song',
    url,
    filenameTemplate: `${id}_song.%(ext)s`
  }).catch((error) => ({ error }));
  assert.ok(runs.every((run) => run.url === url), 'every attempt keeps the selected video');
  return { ...result, order: runs.map((run) => (run.account ? 'account' : 'anonymous')) };
}
const summary = () => logs.findLast((line) => line.startsWith('[Download] '));
const REJECTED =
  'WARNING: [youtube] The provided YouTube account cookies are no longer valid. They have likely been rotated\n';

test('USE_COOKIES=true uses the account first and lets yt-dlp choose clients and Premium audio', async () => {
  process.env.USE_COOKIES = 'true';
  writeCookies();
  answers = [
    {
      stdout: '[info] x: Downloading 1 format(s): 774\n',
      stderr: '[debug] [youtube] Detected YouTube Premium subscription\n'
    }
  ];
  const { order, usedCookies } = await download();
  assert.deepEqual(order, ['account']);
  assert.equal(usedCookies, true);
  assert.equal(runs[0].format, 'bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio');
  assert.doesNotMatch(runs[0].args.join(' '), /player_client/);
  assert.match(
    summary(),
    /auth=account premium=true format=774 required_wait=0\.0s duration=\d+\.\ds fallback=none/
  );
});

test('USE_COOKIES=false stays anonymous first and keeps the account as fallback', async () => {
  for (const value of ['false', undefined]) {
    if (value) process.env.USE_COOKIES = value;
    else delete process.env.USE_COOKIES;
    writeCookies();
    answers = [
      { stdout: '[info] x: Downloading 1 format(s): 251\n[download] Sleeping 5.00 seconds as required by the site...\n' }
    ];
    assert.deepEqual((await download()).order, ['anonymous']);
    assert.match(summary(), /auth=anonymous .*format=251 required_wait=5\.0s .*fallback=none/);
    // The account's own access to a restricted video is still used, as before.
    answers = [{ error: 'Private video. Sign in if you have been granted access' }];
    assert.deepEqual((await download()).order, ['anonymous', 'account']);
    assert.match(summary(), /auth=account .*fallback=restricted/);
  }
});

test('without a usable sign-in the download is anonymous and the reason is reported once', async () => {
  process.env.USE_COOKIES = 'true';
  const cases = [
    ['missing', () => {}],
    ['missing', () => fs.writeFileSync('cookies.txt', '')],
    ['incomplete', () => writeCookies({ names: ['SAPISID', 'PREF'] })],
    ['expired', () => writeCookies({ expires: 1000 })]
  ];
  for (const [reason, prepare] of cases) {
    writeCookies();
    await download();
    fs.rmSync('cookies.txt');
    prepare();
    logs = [];
    assert.deepEqual((await download()).order, ['anonymous']);
    assert.match(summary(), new RegExp(`auth=anonymous .*fallback=cookies-${reason}`));
    await download();
    const warnings = logs.filter((line) => line.startsWith('[YouTube Auth]'));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], new RegExp(`\\(${reason}\\)`));
  }
});

test('a rejected sign-in is not tried again until the cookies are replaced', async () => {
  process.env.USE_COOKIES = 'true';
  writeCookies();
  answers = [
    { stderr: REJECTED, error: 'Sign in to confirm you’re not a bot' },
    { error: 'HTTP Error 403: Forbidden' }
  ];
  // Only anonymous attempts remain in the plan, also after another failure.
  assert.deepEqual((await download()).order, ['account', 'anonymous', 'anonymous']);
  assert.deepEqual((await download()).order, ['anonymous']);
  assert.match(summary(), /fallback=cookies-rejected/);
  writeCookies();
  assert.deepEqual((await download()).order, ['account']);

  // YouTube may refuse the account but still serve the video.
  answers = [{ stderr: REJECTED }];
  assert.equal((await download()).usedCookies, false);
  assert.match(summary(), /auth=anonymous .*fallback=cookies-rejected/);
  assert.deepEqual((await download()).order, ['anonymous']);
});

test('a recoverable account failure falls back anonymously without logging signed URLs', async () => {
  process.env.USE_COOKIES = 'true';
  writeCookies();
  for (const [error, reason] of [
    ['unable to download video data: HTTP Error 403: Forbidden', 'access-denied'],
    ['Requested format is not available', 'format-unavailable'],
    ['The read operation timed out', 'network']
  ]) {
    answers = [
      {
        error: `${error} https://r1.googlevideo.com/videoplayback?pot=SECRET`,
        stderr:
          '[debug] Invoking http downloader on "https://r1.googlevideo.com/videoplayback/sig/SECRET?pot=SECRET"\n' +
          '[debug] [youtube] x: Retrieved a gvs PO Token: SECRET\n'
      }
    ];
    assert.deepEqual((await download()).order, ['account', 'anonymous']);
    assert.match(summary(), new RegExp(`auth=anonymous .*fallback=${reason}`));
  }
});

test('restrictions and provider limits end the request instead of being worked around', async () => {
  process.env.USE_COOKIES = 'true';
  writeCookies();
  for (const [error, providerLimit] of [
    ['HTTP Error 429: Too Many Requests', true],
    ['Sign in to confirm you’re not a bot', true],
    ['Private video', false],
    ['This video is available to members-only', false]
  ]) {
    answers = [{ error }];
    const { order, error: failure } = await download();
    assert.deepEqual(order, ['account'], error);
    assert.equal(failure.providerLimit, providerLimit, error);
  }
});
