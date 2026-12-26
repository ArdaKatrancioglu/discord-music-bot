// Plans LRCLIB searches for an identity and decides which results are the same recording.
// Pure functions; requests, caching and logging belong to lyricsService.
const { normalizeText, tokenize } = require('./searchText');
const { parseLrc } = require('./ttml');
const { alteredKinds, baseTitle, readTitle, splitNames } = require('./trackIdentity');

const MAX_QUERIES = 6;
const MIN_TITLE_SIMILARITY = 0.65;
const MIN_ARTIST_SIMILARITY = 0.4;
const MAX_DURATION_DIFFERENCE = 8;

const compact = (value) => normalizeText(value).replace(/ /g, '');

function tokenSimilarity(left, right) {
  const a = new Set(tokenize(left));
  const b = new Set(tokenize(right));
  if (!a.size || !b.size) return 0;
  if (compact(left) === compact(right)) return 1;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection++;
  return intersection / new Set([...a, ...b]).size;
}

// --- Title and artist spellings --------------------------------------------------------------

const isLatin = (value) => /\p{Script=Latin}/u.test(value);

// Other ways a catalogue may write the title: one language of "アイドル - Idol", or without a
// subtitle in brackets.
function titleVariants(title) {
  const base = baseTitle(title);
  const variants = [base];
  const halves = base.split(/\s*[-–—]\s+|\s+[-–—]\s*/).filter((half) => normalizeText(half));
  const nonLatin = (value) =>
    /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(value);
  if (halves.length === 2 && nonLatin(halves[0]) !== nonLatin(halves[1])) variants.push(...halves);
  const plain = base.replace(/\s*[([][^)\]]*[)\]]\s*/g, ' ').trim();
  if (normalizeText(plain)) variants.push(plain);
  const seen = new Set();
  return variants.filter((variant) => {
    const key = compact(variant);
    return key && !seen.has(key) && seen.add(key);
  });
}

function titleSimilarity(left, right) {
  let best = 0;
  titleVariants(left).forEach((a, i) =>
    titleVariants(right).forEach((b, j) => {
      // A match that ignores part of a title is weaker than a complete one.
      best = Math.max(best, tokenSimilarity(a, b) * (i || j ? 0.9 : 1));
    })
  );
  return best;
}

function catalogueArtists(value) {
  return String(value || '')
    .split(/\s*[;/]\s*|\s+(?:feat|ft|featuring|with|x)\b\.?\s+/i)
    .flatMap((name) => splitNames(name));
}

function artistSimilarity(candidate, artist) {
  const similarity = tokenSimilarity(candidate, artist);
  const names = new Set(catalogueArtists(candidate).map(compact));
  // Catalogues differ in which guests they list; the main artist must agree.
  const main = catalogueArtists(artist)[0];
  return main && names.has(compact(main)) ? Math.max(similarity, 0.8) : similarity;
}

// Part 2 is another song than part 1, however similar the words are.
function numbersOf(title) {
  return tokenize(baseTitle(title))
    .filter((token) => /^\d+$/.test(token))
    .sort()
    .join();
}

const GENERIC_VERSION =
  /^(?:dj|remix|rmx|mix|bootleg|mashup|official|the|by|version|edit|radio|live)$/;
function remixers(title) {
  const label = readTitle(title, { structured: true }).versions.join(' ');
  return tokenize(label).filter((token) => !GENERIC_VERSION.test(token));
}

function versionsAgree(result, identity) {
  const wanted = alteredKinds(identity.title);
  const offered = new Set(alteredKinds(result.trackName));
  // Concert albums often leave the track names unmarked.
  if (/\blive (?:at|in|from)\b|[([]live[)\]]/i.test(result.albumName || '')) offered.add('live');
  if (wanted.length !== offered.size || !wanted.every((kind) => offered.has(kind))) return false;
  if (!offered.has('remix')) return true;
  const [ours, theirs] = [remixers(identity.title), remixers(result.trackName)];
  return !ours.length || !theirs.length || ours.some((name) => theirs.includes(name));
}

// --- Candidates ------------------------------------------------------------------------------

function scoreCandidate(result, identity) {
  const titleScore = titleSimilarity(result.trackName, identity.title) * 60;
  const artistScore = identity.artist
    ? artistSimilarity(result.artistName, identity.artist) * 35
    : 0;
  const albumScore = identity.album ? tokenSimilarity(result.albumName, identity.album) * 10 : 0;
  let durationScore = 0;
  let durationDifference = null;

  if (identity.duration && Number.isFinite(Number(result.duration ?? NaN))) {
    durationDifference = Math.abs(Number(result.duration) - identity.duration);
    if (durationDifference <= 3) durationScore = 55;
    else if (durationDifference <= 8) durationScore = 30;
    else if (durationDifference <= 15) durationScore = 10;
    else durationScore = -Math.min(40, durationDifference);
  }

  return {
    titleScore,
    artistScore,
    albumScore,
    durationScore,
    durationDifference,
    total: titleScore + artistScore + albumScore + durationScore
  };
}

function namesAgree(result, identity, durationDifference) {
  const title = titleSimilarity(result.trackName, identity.title);
  if (!identity.artist) {
    // The artist may still be part of a title that has no separator.
    const both = `${result.artistName || ''} ${baseTitle(result.trackName || '')}`;
    if (tokenSimilarity(both, baseTitle(identity.title)) >= 0.8) return null;
  }
  if (title < MIN_TITLE_SIMILARITY) return 'title';
  if (numbersOf(result.trackName) !== numbersOf(identity.title)) return 'title';
  if (!identity.artist) return null;
  if (artistSimilarity(result.artistName, identity.artist) >= MIN_ARTIST_SIMILARITY) return null;
  // ポルカドットスティングレイ / Polkadot Stingray cannot be compared, so the rest must be exact.
  const comparable = isLatin(String(result.artistName)) === isLatin(identity.artist);
  return !comparable && title >= 0.9 && durationDifference !== null && durationDifference <= 2
    ? null
    : 'artist';
}

// Why a result is not usable for this recording, or null when it is.
function rejectionReason(result, identity) {
  if (!result) return 'malformed';
  const { durationDifference } = scoreCandidate(result, identity);
  const names = namesAgree(result, identity, durationDifference);
  if (names) return names;
  if (!versionsAgree(result, identity)) return 'version';
  // LRCLIB timing belongs to the playable recording, not necessarily its album counterpart.
  if (durationDifference !== null && durationDifference > MAX_DURATION_DIFFERENCE)
    return 'duration';
  const lines = parseLrc(result.syncedLyrics);
  if (identity.duration && lines.some((line) => line.timestamp > identity.duration + 1))
    return 'timestamps';
  if (!lines.length && !result.plainLyrics?.trim())
    return result.instrumental ? 'instrumental' : 'no-lyrics';
  return null;
}

// Rejection under the most favourable reading. Other readings must agree completely, because
// they replace the artist as well.
function assessCandidate(result, identity, alternatives = []) {
  let rejection = rejectionReason(result, identity);
  let reading = identity;
  for (const other of alternatives) {
    if (!rejection) break;
    const alternative = { ...identity, ...other };
    if (other.artist && !rejectionReason(result, alternative)) {
      rejection = null;
      reading = alternative;
    }
  }
  return { rejection, score: scoreCandidate(result || {}, reading) };
}

function isSynced(result) {
  return parseLrc(result?.syncedLyrics).length > 0;
}

function selectBestResult(results, identity, alternatives) {
  if (!Array.isArray(results)) return null;
  return (
    results
      .map((result) => ({ result, ...assessCandidate(result, identity, alternatives) }))
      .filter(({ rejection }) => !rejection)
      .sort(
        (a, b) =>
          Number(isSynced(b.result)) - Number(isSynced(a.result)) || b.score.total - a.score.total
      )[0]?.result || null
  );
}

// --- Queries ---------------------------------------------------------------------------------

// Progressively relaxed searches, without two that ask the same question.
function buildSearchQueries(identity, alternatives = []) {
  const title = identity.title.replace(/\s*[([](?:prod|produced)\b[^)\]]*[)\]]/gi, '').trim();
  const { artist, album } = identity;
  const variants = titleVariants(identity.title);
  const main = splitNames(artist, { joint: true })[0] || '';
  const queries = [];
  const seen = new Set();
  const add = (label, query) => {
    const text = query.query ?? query.title;
    if (!normalizeText(text)) return;
    const key = [query.query !== undefined, text, query.artist, query.album].map(compact).join('|');
    if (seen.has(key)) return;
    seen.add(key);
    queries.push({ label, ...query });
  };

  add('metadata', { title, artist, ...(album ? { album } : {}) });
  if (artist) {
    if (album) add('metadata without album', { title, artist });
    add('keyword fallback', { query: `${artist} - ${title}` });
    add('main artist', { title: variants[0], artist: main });
  } else {
    add('keyword fallback', { query: title });
  }
  for (const other of alternatives)
    add('alternative reading', { title: baseTitle(other.title), artist: other.artist });
  for (const variant of variants.slice(1)) add('title variant', { title: variant, artist: main });

  const last = queries.length;
  add('title-only fallback', { title: variants[0] || title });
  const titleOnly = queries.slice(last);
  return [...queries.slice(0, Math.min(last, MAX_QUERIES - titleOnly.length)), ...titleOnly];
}

module.exports = {
  assessCandidate,
  buildSearchQueries,
  isSynced,
  rejectionReason,
  scoreCandidate,
  selectBestResult
};
