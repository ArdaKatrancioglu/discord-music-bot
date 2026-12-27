const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');

// Whether cookies.txt holds a YouTube sign-in. yt-dlp needs LOGIN_INFO and one of the account IDs;
// without them it silently works anonymously. Cookie values never leave this module.
const LOGIN = 'LOGIN_INFO';
const ACCOUNT_IDS = ['SAPISID', '__Secure-1PAPISID', '__Secure-3PAPISID'];

// The sign-in YouTube refused, so that it is not tried again until cookies.txt is replaced.
let rejectedSession = null;
let reported = false;

function parseSession(text) {
  const now = Date.now() / 1000;
  const found = new Map();
  let expired = false;
  for (const line of text.split(/\r?\n/)) {
    const [domain, , , , expires, name, value] = line.replace(/^#HttpOnly_/, '').split('\t');
    if (!value || !/(^|\.)youtube\.com$/.test(domain)) continue;
    if (name !== LOGIN && !ACCOUNT_IDS.includes(name)) continue;
    if (Number(expires) && Number(expires) <= now) expired = true;
    else found.set(name, value);
  }
  if (!found.has(LOGIN) || found.size < 2) {
    return { usable: false, reason: expired ? 'expired' : 'incomplete' };
  }
  const id = createHash('sha256')
    .update(JSON.stringify([...found].sort()))
    .digest('hex');
  return { usable: true, id };
}

// { usable, reason }: reason is missing, incomplete, expired or rejected.
function readSession() {
  let session;
  try {
    const text = fs.readFileSync(path.join(process.cwd(), 'cookies.txt'), 'utf8');
    session = text.trim() ? parseSession(text) : { usable: false, reason: 'missing' };
  } catch {
    session = { usable: false, reason: 'missing' };
  }
  if (session.usable && session.id === rejectedSession) {
    session = { usable: false, reason: 'rejected' };
  }
  return session;
}

// Reports a problem once, and again only after the cookies were usable in between.
function reportSession({ usable, reason }) {
  if (!usable && !reported) {
    console.warn(
      `[YouTube Auth] No usable sign-in in cookies.txt (${reason}); continuing anonymously. ` +
        'Export the cookies again to use the account.'
    );
  }
  reported = !usable;
}

// Checks yt-dlp's output after a run with `session`. Returns whether YouTube refused it.
function noteRejection(session, output) {
  if (!session.usable || !/account cookies are no longer valid/i.test(output)) return false;
  rejectedSession = session.id;
  return true;
}

module.exports = { noteRejection, readSession, reportSession };
