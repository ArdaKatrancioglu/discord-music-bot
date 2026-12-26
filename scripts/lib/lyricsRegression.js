// Evaluates a parser against the annotated library export. Used by the regression test and by
// scripts/lyrics-regression.js; nothing here is loaded by the bot.
const { normalizeText } = require('../../src/core/searchText');
const records = require('../../test/fixtures/lyrics-parser-ground-truth.json');

const FIELDS = ['title', 'artist', 'album', 'duration'];
const ALTERED =
  /\b(live|canli|remix|acoustic|akustik|nightcore|slowed|sped up|cover|version|versiyon|mix|edit|remaster(ed)?)\b/;

// The record as the bot reads it from its library.
function toTrack(record) {
  const source = record.originalMetadata;
  const track = {
    id: source.video_id,
    title: source.title,
    artist: source.artist,
    album: source.album,
    videoTitle: source.video_title,
    duration: source.duration,
    url: source.url,
    musicId: source.music_id
  };
  if (source.display_title) track.displayTitle = source.display_title;
  if (source.metadata_source) track.metadataSource = source.metadata_source;
  const artists = JSON.parse(source.artists);
  if (artists.length) track.artists = artists;
  return track;
}

// Case, punctuation and spacing do not change an LRCLIB lookup; letters and accents do.
function lookupForm(value) {
  return String(value ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\u0307/g, '')
    .replace(/ı/g, 'i')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
}

function compareField(field, expected, actual) {
  if (field === 'duration') return (expected ?? null) === (actual ?? null) ? 'exact' : 'mismatch';
  if (String(expected ?? '') === String(actual ?? '')) return 'exact';
  return lookupForm(expected) === lookupForm(actual) ? 'equivalent' : 'mismatch';
}

function classifyFailure(record, actual, failed) {
  if (!failed.length) return null;
  const { expected } = record;
  if (failed.includes('title') && !actual.title) return 'title-missing';
  if (
    lookupForm(expected.title) === lookupForm(actual.artist) &&
    lookupForm(expected.artist) === lookupForm(actual.title)
  )
    return 'orientation-swapped';
  if (failed.includes('title')) {
    const wanted = normalizeText(expected.title);
    const got = normalizeText(actual.title);
    const wantedVersion = ALTERED.test(wanted);
    if (wantedVersion !== ALTERED.test(got))
      return wantedVersion ? 'version-lost' : 'version-invented';
    if (/\b(feat|ft)\b/.test(got) && !/\b(feat|ft)\b/.test(wanted)) return 'feature-in-title';
    if (got.includes(wanted)) return 'title-extra-text';
    return 'title-wrong';
  }
  if (failed.includes('artist')) {
    if (!actual.artist) return 'artist-missing';
    if (normalizeText(expected.artist) === normalizeText(actual.artist)) return 'artist-spelling';
    const wanted = normalizeText(expected.artist);
    const got = normalizeText(actual.artist);
    if (wanted.startsWith(got)) return 'artist-incomplete';
    if (got.includes(wanted)) return 'artist-extra-names';
    return 'artist-wrong';
  }
  return `${failed[0]}-wrong`;
}

function evaluateRecord(record, parse) {
  const actual = parse(toTrack(record), record);
  const { strict, assertFields, status } = record.annotation;
  const fields = {};
  for (const field of FIELDS) {
    const comparison = compareField(field, record.expected[field], actual[field]);
    fields[field] = {
      asserted: strict && assertFields.includes(field),
      // An unasserted field is reported for information only, never as a success.
      result: strict && assertFields.includes(field) ? comparison : 'not-asserted',
      ...(strict && assertFields.includes(field) ? {} : { observed: comparison })
    };
  }
  const failed = FIELDS.filter((field) => fields[field].result === 'mismatch');
  return {
    id: record.id,
    input: record.rawMetadata,
    videoTitle: record.videoTitle,
    structured: Boolean(record.metadataSource),
    expected: record.expected,
    actual,
    fields,
    status: !strict ? 'not-asserted' : failed.length ? 'fail' : 'pass',
    exact: strict
      ? FIELDS.every((f) => !['equivalent', 'mismatch'].includes(fields[f].result))
      : null,
    failure: strict ? classifyFailure(record, actual, failed) : null,
    annotation: {
      status,
      strict,
      assertFields,
      albumEvidence: record.annotation.albumEvidence,
      durationEvidence: record.annotation.durationEvidence,
      notes: record.annotation.notes
    }
  };
}

function tally(results) {
  const strict = results.filter((result) => result.annotation.strict);
  const accuracy = (field) => {
    const asserted = strict.filter((result) => result.fields[field].asserted);
    const count = (...kinds) =>
      asserted.filter((result) => kinds.includes(result.fields[field].result)).length;
    return {
      asserted: asserted.length,
      correct: count('exact', 'equivalent'),
      exact: count('exact')
    };
  };
  return {
    strict: strict.length,
    passed: strict.filter((result) => result.status === 'pass').length,
    exact: strict.filter((result) => result.exact).length,
    ...Object.fromEntries(FIELDS.map((field) => [field, accuracy(field)]))
  };
}

function summarize(results) {
  const failures = {};
  for (const { failure } of results) if (failure) failures[failure] = (failures[failure] || 0) + 1;
  const unasserted = {};
  for (const result of results.filter((item) => !item.annotation.strict)) {
    const group = (unasserted[result.annotation.status] ||= { records: 0, agreesWithCandidate: 0 });
    group.records++;
    if (['title', 'artist'].every((field) => result.fields[field].observed !== 'mismatch'))
      group.agreesWithCandidate++;
  }
  return {
    records: results.length,
    overall: tally(results),
    withStructuredMetadata: tally(results.filter((result) => result.structured)),
    withoutStructuredMetadata: tally(results.filter((result) => !result.structured)),
    failures,
    unasserted
  };
}

function evaluate(parse) {
  const results = records.map((record) => evaluateRecord(record, parse));
  return { summary: summarize(results), results };
}

module.exports = { evaluate, lookupForm, records, toTrack };
