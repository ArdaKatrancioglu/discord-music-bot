// Decides whether a YouTube Music search result is the recording a text query asks for.
// Requests, pacing and caching belong to YouTubeMusicResolver.
const { fuzzyScorers, normalizeText, scoreTrack, tokenize } = require('./searchText');
const { baseTitle, parseTrackIdentity } = require('./trackIdentity');

const MIN_QUALITY = 0.85;
const SIMILAR_WORD = 80;

// Words that ask for an upload or connect names, unless the song itself contains them.
const FILLER = new Set(
  (
    'official offical audio video videosu music muzik lyrics lyric sozleri sarki sarkisi song hd hq 4k mv klip clip ' +
    'visualizer by and ve feat ft featuring x the'
  ).split(' ')
);
// Names for the ordinary release, which catalogues list without them.
const EDITION =
  /\b(?:album|original|explicit) (?:version|mix)\b|\b(?:(?:19|20)\d{2} )?remaster(?:ed)?(?: (?:19|20)\d{2})?\b/g;
const KINDS = {
  live: /\b(?:live|canli|konser\w*|concert|unplugged|performance)\b/,
  remix: /\b(?:remix|rmx|bootleg|mashup)\b/,
  acoustic: /\b(?:acoustic|akustik\w*|piano)\b/,
  nightcore: /\bnightcore\b/,
  slowed: /\b(?:slowed|slow|reverb)\b/,
  sped: /\b(?:sped|speed)\b/,
  cover: /\bcover\b/,
  instrumental: /\b(?:instrumental|karaoke)\b/
};

// The versions named by words that are not part of the song's own title, so that "Cover Me",
// "Live Forever" and "Slow" are ordinary songs.
function kindsBeyondTitle(tokens, titleTokens) {
  const rest = tokens.filter((token) => !titleTokens.includes(token)).join(' ');
  return Object.keys(KINDS).filter((kind) => KINDS[kind].test(rest));
}

function titleForms(title) {
  const base = baseTitle(title);
  const plain = base.replace(/\s*[([][^)\]]*[)\]]\s*/g, ' ');
  return [base, plain, ...base.split(/\s+\/\s+/)].map(tokenize).filter((tokens) => tokens.length);
}

const isLatin = (value) => /\p{Script=Latin}/u.test(value);

// null when the candidate is another song or version, otherwise how completely it was named.
function assess(candidate, query, rank, ratio) {
  // Each word once: titles such as "Tak Tak Tak" are scored by their distinct words.
  const queryTokens = [
    ...new Set(
      tokenize(
        normalizeText(query)
          .replace(EDITION, ' ')
          .replace(/\b(sped|speed) up\b/g, '$1')
      )
    )
  ];
  const forms = titleForms(candidate.title);
  if (!forms.length || !queryTokens.length) return { reason: 'no-match' };
  const artists = candidate.artists.map((artist) => tokenize(artist.name));
  const words = new Set([...tokenize(candidate.title), ...artists.flat()]);
  const album = new Set(tokenize(candidate.album));
  const asked = queryTokens.filter((token) => words.has(token) || !FILLER.has(token));
  if (!asked.length) return { reason: 'no-match' };

  const fields = {
    title: normalizeText(candidate.title),
    artist: normalizeText(candidate.artist)
  };
  const match = scoreTrack(asked, fields, new Map(), 1, ratio);
  const kindWord = (token) => Object.values(KINDS).some((pattern) => pattern.test(token));
  const unmatched = match.unmatchedTokens.filter((token) => !album.has(token) && !kindWord(token));

  const near = (word) =>
    asked.some(
      (token) =>
        token === word ||
        (Math.min(token.length, word.length) > 3 && ratio(token, word) >= SIMILAR_WORD)
    );
  const joined = tokenize(query).join('');
  const coverage = Math.max(
    ...forms.map((form) =>
      form.join('').length > 3 && joined.includes(form.join(''))
        ? 1
        : form.filter(near).length / form.length
    )
  );
  const namesArtist = artists.some((name) => name.length && name.every(near));
  const onlyArtist = artists.some(
    (name) =>
      name.join(' ') === asked.join(' ') || [...name].sort().join() === [...asked].sort().join()
  );

  // 米津玄師 / Kenshi Yonezu: names in different scripts cannot be compared, so only the first
  // result with the exact title is trusted.
  const foreignName =
    rank === 0 &&
    coverage === 1 &&
    unmatched.length > 0 &&
    unmatched.every((token) => isLatin(token) !== isLatin(candidate.artist));
  if (unmatched.length && !foreignName) return { reason: 'no-match' };
  // A few words of a longer title only count next to its artist, near the top.
  if (!onlyArtist && !(coverage >= 0.75 || (coverage >= 0.5 && namesArtist && rank < 3)))
    return { reason: 'no-match' };

  const base = forms[0];
  const wanted = kindsBeyondTitle(queryTokens, base);
  const offered = new Set(kindsBeyondTitle(tokenize(candidate.title), base));
  if (/\blive (?:at|in|from)\b|[([]live[)\]]/i.test(candidate.album || '')) offered.add('live');
  if (wanted.length !== offered.size || !wanted.every((kind) => offered.has(kind)))
    return { reason: 'version-unavailable' };

  const scored = scoreTrack(
    asked.filter((token) => !match.unmatchedTokens.includes(token)),
    fields,
    new Map(),
    1,
    ratio
  );
  if (scored.quality < MIN_QUALITY) return { reason: 'no-match' };
  return { coverage: onlyArtist ? 0 : coverage };
}

// The best acceptable candidate, or why there is none. Candidates are in provider order, which
// decides between songs that were named equally well.
async function selectSong(query, candidates) {
  if (!candidates.length) return { track: null, reason: 'no-results' };
  const { tokenRatio } = await fuzzyScorers();
  const selection = choose(query, candidates, tokenRatio);
  // A pasted video title still carries upload labels and channel names.
  const { artist, title } = parseTrackIdentity({ title: query });
  const cleaned = `${artist} ${title}`.trim();
  const kinds = (text) => kindsBeyondTitle(tokenize(text), []);
  // Cleaning must not turn a request for a live version into one for the original.
  const lostKind = kinds(query).some((kind) => !kinds(cleaned).includes(kind));
  if (selection.track || !title || lostKind || normalizeText(cleaned) === normalizeText(query))
    return selection;
  const second = choose(cleaned, candidates, tokenRatio);
  return second.track || second.reason === 'version-unavailable' ? second : selection;
}

function choose(query, candidates, tokenRatio) {
  let best = null;
  let reason = 'no-match';
  candidates.forEach((candidate, rank) => {
    const result = assess(candidate, query, rank, tokenRatio);
    if (result.reason) {
      if (result.reason === 'version-unavailable') reason = result.reason;
    } else if (!best || result.coverage > best.coverage)
      best = { track: candidate, rank, coverage: result.coverage };
  });
  return best ? { track: best.track, rank: best.rank, reason: null } : { track: null, reason };
}

const METADATA_FIELDS = ['title', 'artist', 'artistIds', 'album', 'albumId', 'duration', 'artwork'];

// Which of the fields a complete search result has are missing, for diagnostics.
function missingMetadata(track) {
  const present = {
    title: track.title,
    artist: track.artist,
    artistIds: track.artists?.length && track.artists.every((artist) => artist.id),
    album: track.album,
    albumId: track.albumId,
    duration: track.duration,
    artwork: track.artworkUrl
  };
  return METADATA_FIELDS.filter((field) => !present[field]);
}

module.exports = { missingMetadata, selectSong };
