const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { evaluate, records, toTrack } = require('../scripts/lib/lyricsRegression');
const { createArtistDirectory, parseTrackIdentity } = require('../src/core/trackIdentity');

// Strict records the parser is known not to solve, with the reason. The list must match the
// failures exactly: a regression and an unnoticed improvement both fail this test.
const KNOWN_FAILURES = {
  // The expected artist credit contradicts that of equally formed records.
  '2E_Jdr15VFI': 'annotation: "A (feat B) - T" expects both; k10GEc3bWPc expects only A',
  Ahpy45kbVTA: 'annotation: "A FT. B - T" expects both; t4UdbmfIFAc and m-GUEScJgyY only A',
  // The input does not contain the expected text.
  Ui1qIP4iGG8: 'artist Noisecream is not in the input',
  '6vw9JCgpTes': '"(Cover)" is not in the input',
  'KKrLINa-Ggw': 'romanized artist NOWIMYOUNG and the end of the show caption are not in the input',
  // Nothing in the text marks where the artist, title or subtitle ends.
  t2I6NwFPIdo: 'title-first with two artists unknown to the library',
  'GartxG8-keE': 'no separator between artist and title',
  cEK6AULFHFY: 'no separator between artist and title',
  etR_k5FqBHA: 'no separator between artist and title',
  Nu9hjH0K7Oo: 'album name in brackets looks like a subtitle',
  yOABhO85YqE: 'album name in brackets looks like a subtitle',
  oXEyW4rA4Z8: 'the real title is in the brackets, a lyric line precedes it',
  tIQsqJKa9Xs: 'an unbracketed year can be part of a title (Disco 2000)',
  Cxvg_vv0G0A: 'unbracketed uploader slang "Ful Kaynak"',
  // Bilingual or free-form titles without one derivable form.
  stz4REoD2xk: 'expects one of two languages; 7SXvLQNsaKs expects the other',
  '7SXvLQNsaKs': 'unmarked TV show name after the title',
  lIxQe1R5hs0: '"+ Zara Larsson" expected as a version label'
};

const directory = createArtistDirectory(records.flatMap((record) => toTrack(record).artists || []));

test('the ground truth is complete and unmodified', () => {
  assert.equal(records.length, 690);
  assert.equal(new Set(records.map((record) => record.id)).size, 690);
  assert.equal(records.filter((record) => record.annotation.strict).length, 622);
  assert.equal(
    crypto.createHash('sha256').update(JSON.stringify(records)).digest('hex'),
    '1db3b52dbd29794c2e1dbb452a74a25e07912855cc82d308f4b1f08e4de17d1e'
  );
});

test('all strict annotations hold except the explained ones', () => {
  const { summary, results } = evaluate((track) => parseTrackIdentity(track, directory));
  const failed = results.filter((result) => result.status === 'fail');
  assert.deepEqual(
    failed.map((result) => result.id).sort(),
    Object.keys(KNOWN_FAILURES).sort(),
    JSON.stringify(
      failed.map(({ id, actual }) => ({ id, ...actual })),
      null,
      1
    )
  );
  assert.equal(summary.overall.passed, 622 - Object.keys(KNOWN_FAILURES).length);
  // Ambiguous, conflicting and non-musical records are never counted as passed.
  const others = results.filter((result) => !result.annotation.strict);
  assert.equal(others.length, 68);
  assert.ok(others.every((result) => result.status === 'not-asserted' && result.exact === null));
});

test('every record keeps the identity contract', () => {
  for (const record of records) {
    const identity = parseTrackIdentity(toTrack(record), directory);
    assert.deepEqual(Object.keys(identity), ['title', 'artist', 'album', 'duration']);
    for (const field of ['title', 'artist', 'album'])
      assert.equal(typeof identity[field], 'string');
  }
});

test('raw video titles alone identify most recordings', () => {
  // Structured metadata is hidden, so these records were not what the rules were written for.
  const { results } = evaluate((track) =>
    parseTrackIdentity(
      {
        id: track.id,
        title: track.videoTitle,
        videoTitle: track.videoTitle,
        duration: track.duration
      },
      directory
    )
  );
  const named = results.filter(
    (result) => result.structured && result.annotation.strict && / [-–—] /.test(result.videoTitle)
  );
  const correct = named.filter((result) =>
    ['title', 'artist'].every((field) => result.fields[field].result !== 'mismatch')
  );
  assert.ok(correct.length / named.length >= 0.9, `${correct.length}/${named.length}`);
});
