const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildSearchQueries,
  rejectionReason,
  selectBestResult
} = require('../src/core/lyricsMatching');
const { analyzeTrackIdentity } = require('../src/core/trackIdentity');
const { fetchSyncedLyrics } = require('../src/services/lyricsService');

const synced = '[00:01.00]one\n[00:05.00]two';
const identity = (title, artist, duration = 200, album = '') => ({
  title,
  artist,
  album,
  duration
});
const candidate = (trackName, artistName, extra) => ({
  trackName,
  artistName,
  duration: 200,
  syncedLyrics: synced,
  ...extra
});
const reason = (result, wanted) => rejectionReason(result, wanted);

test('queries relax step by step, without guests or duplicates', () => {
  const { identity: parsed, alternatives } = analyzeTrackIdentity({
    title: 'NLE Choppa - Shotta Flow Remix ft. Blueface (Official Music Video)',
    duration: 202
  });
  const queries = buildSearchQueries(parsed, alternatives);
  assert.deepEqual(queries[0], {
    label: 'metadata',
    title: 'Shotta Flow Remix',
    artist: 'NLE Choppa'
  });
  assert.equal(queries.at(-1).label, 'title-only fallback');
  assert.doesNotMatch(JSON.stringify(queries), /Blueface|Official/i);

  for (const wanted of [
    identity('Song', ''),
    identity('Song', 'Act', 200, 'Album'),
    identity('アイドル - Idol (Live)', 'YOASOBI, Someone', 200, 'Album'),
    identity('A (Prod. by X) (Remix)', 'One, Two & Three', 200, 'Album')
  ]) {
    const list = buildSearchQueries(wanted, [{ title: 'Act', artist: 'Song' }]);
    const keys = list.map(({ label: _label, ...query }) => JSON.stringify(query).toLowerCase());
    assert.equal(new Set(keys).size, keys.length);
    assert.ok(list.length <= 6);
    assert.doesNotMatch(JSON.stringify(list), /Prod/);
  }
  assert.deepEqual(buildSearchQueries(identity('', '')), []);
});

test('other recordings of the same song are rejected', () => {
  const original = identity('Song', 'Act');
  const remix = identity('Song (DJ One Remix)', 'Act');
  assert.equal(reason(candidate('Song', 'Act'), original), null);
  assert.equal(reason(candidate('Song (Remix)', 'Act'), original), 'version');
  assert.equal(reason(candidate('Song (Live)', 'Act'), original), 'version');
  assert.equal(
    reason(candidate('Song', 'Act', { albumName: 'Live at Wembley' }), original),
    'version'
  );
  assert.equal(reason(candidate('Song', 'Act'), remix), 'version');
  assert.equal(reason(candidate('Song (DJ Two Remix)', 'Act'), remix), 'version');
  assert.equal(
    reason(candidate('Song - DJ One Remix', 'Act'), identity('Song - DJ One Remix', 'Act')),
    null
  );
  assert.equal(reason(candidate('Song (Remix)', 'Act'), identity('Song Remix', 'Act')), null);
  assert.equal(
    reason(candidate('Song', 'Act'), identity('Song (Slowed + Reverb)', 'Act')),
    'version'
  );
  // Editions with the same words and timing stay compatible.
  assert.equal(reason(candidate('Song', 'Act'), identity('Song (2012 Remaster)', 'Act')), null);
  assert.equal(reason(candidate('Song', 'Act'), identity('Song (Radio Edit)', 'Act')), null);
  assert.equal(reason(candidate('Live Forever', 'Act'), identity('Live Forever', 'Act')), null);
  assert.equal(reason(candidate('Song', 'Act', { duration: 212 }), original), 'duration');
  assert.equal(reason(candidate('Song Pt. 1', 'Act'), identity('Song Pt. 2', 'Act')), 'title');
  assert.equal(reason(null, original), 'malformed');
  const silent = { syncedLyrics: null, plainLyrics: null };
  assert.equal(
    reason(candidate('Song', 'Act', { ...silent, instrumental: true }), original),
    'instrumental'
  );
  assert.equal(reason(candidate('Song', 'Act', silent), original), 'no-lyrics');
});

test('catalogue spellings of titles and artists match, unrelated ones do not', () => {
  const wanted = identity('アイドル - Idol', 'YOASOBI');
  assert.equal(reason(candidate('アイドル', 'YOASOBI'), wanted), null);
  assert.equal(
    reason(candidate('Song (feat. Guest)', 'Act feat. Guest'), identity('Song', 'Act')),
    null
  );
  assert.equal(reason(candidate('KIRIKLAR', 'Isin'), identity('Kırıklar', 'Işın')), null);
  assert.equal(reason(candidate('Song', 'Act, B, C, D, E'), identity('Song', 'Act')), null);
  assert.equal(reason(candidate('Song', 'Other'), identity('Song', 'Act')), 'artist');
  assert.equal(reason(candidate('Another Tune', 'Act'), identity('Song', 'Act')), 'title');
  // An artist that was never separated from the title.
  assert.equal(
    reason(candidate('Take It to the Hole', 'LMFAO'), identity('LMFAO Take it to the hole', '')),
    null
  );
  assert.equal(
    selectBestResult([candidate('Foo', 'Bar')], identity('Bar', 'Foo'), [
      { title: 'Foo', artist: 'Bar' }
    ]).trackName,
    'Foo'
  );
  assert.equal(selectBestResult([candidate('Foo', 'Bar')], identity('Bar', 'Foo')), null);
});

async function searchWith(t, track, respond) {
  const urls = [];
  const logs = [];
  t.mock.method(global, 'fetch', async (url) => {
    urls.push(url);
    const body = respond(url, urls.length);
    if (body instanceof Error) throw body;
    return typeof body === 'number'
      ? { ok: false, status: body }
      : { ok: true, status: 200, json: async () => body };
  });
  t.mock.method(console, 'warn', (message, details) => logs.push({ message, ...details }));
  const outcome = await fetchSyncedLyrics(track).catch((error) => error);
  return { urls, logs, outcome };
}

test('the search stops at the first reliable synced result', async (t) => {
  const { urls, outcome } = await searchWith(
    t,
    { title: 'Early Act - Early Song', duration: 200 },
    () => [candidate('Early Song', 'Early Act')]
  );
  assert.equal(urls.length, 1);
  assert.equal(outcome.length, 2);
});

test('a plain result is kept while one more search looks for a synced one', async (t) => {
  const plain = candidate('Plain Song', 'Plain Act', { syncedLyrics: null, plainLyrics: 'words' });
  const { urls, logs, outcome } = await searchWith(
    t,
    { title: 'Plain Act - Plain Song', duration: 200 },
    () => [plain]
  );
  assert.equal(outcome, null);
  assert.equal(urls.length, 2);
  assert.equal(logs[0].failure, 'plain-lyrics-only');
});

test('failures are told apart, and only real misses are cached', async (t) => {
  const track = (name) => ({ title: `${name} Act - ${name} Song`, duration: 200 });
  const nothing = await searchWith(t, track('Nothing'), () => []);
  assert.equal(nothing.logs[0].failure, 'no-search-results');
  const requests = nothing.urls.length;
  assert.equal(await fetchSyncedLyrics(track('Nothing')), null);
  assert.equal(nothing.urls.length, requests, 'the miss is cached');

  const wrong = await searchWith(t, track('Wrong'), () => [
    candidate('Wrong Song (Remix)', 'Wrong Act')
  ]);
  assert.equal(wrong.outcome, null, 'no match is forced');
  assert.equal(wrong.logs[0].failure, 'no-compatible-candidate');
  assert.equal(wrong.logs[0].attempts[0].candidates[0].rejection, 'version');
  assert.ok(wrong.logs[0].attempts.every((attempt) => attempt.label !== 'alternative reading'));

  const instrumental = await searchWith(t, track('Silent'), () => [
    candidate('Silent Song', 'Silent Act', {
      syncedLyrics: null,
      plainLyrics: null,
      instrumental: true
    })
  ]);
  assert.equal(instrumental.logs[0].failure, 'lyrics-unavailable');

  const unparsed = await searchWith(t, { title: '()', duration: 200 }, () => []);
  assert.equal(unparsed.urls.length, 0);
  assert.equal(unparsed.logs[0].failure, 'identity-not-parsed');

  const down = await searchWith(t, track('Down'), () => 503);
  assert.equal(down.outcome.httpStatus, 503);
  const recovered = await searchWith(t, track('Down'), () => [candidate('Down Song', 'Down Act')]);
  assert.equal(recovered.outcome.length, 2, 'an API error is not a cached miss');
});
