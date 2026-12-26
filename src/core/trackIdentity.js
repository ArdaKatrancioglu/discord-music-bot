// Derives the recording identity { title, artist, album, duration } from a library track or a raw
// video title. Pure text processing: no network, no database and no per-track knowledge.
const { normalizeText } = require('./searchText');

const compact = (value) => normalizeText(value).replace(/ /g, '');
const wordsOf = (value) => normalizeText(value).split(' ').filter(Boolean);

// --- Vocabulary ------------------------------------------------------------------------------
// These patterns run on normalizeText() output: lower case, no accents, single spaces.

// Describes the upload, not the recording.
const UPLOAD =
  /\b(official|offical|resmi|video|videosu|audio|lyrics?|visuali[sz]er|mv|m v|clip|klip|hd|hq|uhd|4k|\d{3,4}p|\d+ ?fps|sozleri|kalite|quality|full stream|sub espanol|subtitulado|\d+ (?:hours?|saat)|yeni album|new album|single \d{4})\b/;
const PICTURE_QUALITY = /\b(hd|hq|4k|\d{3,4}p|video)\b/;
// What a recording was released for.
const CONTEXT =
  /^(?:taken )?from\b(?!.*\bvault\b)|\b(?:ost|soundtrack|dizi muzigi|film muzigi|anthem)\b/;
const FEATURE = /^(?:feat|ft|featuring|with|duet)\b/;
const CREDIT = /^(?:prod|produced|producer|dir|directed|shot)\b/;
const YEAR = /^(?:19|20)\d{2}$/;
const VERSION =
  /\b(?:remix|rmx|version|versiyonu?|ver|live|canli|konseri|concert|acoustic|akustik\w*|unplugged|nightcore|slowed|reverb|(?:sped|speed) up|remaster(?:ed)?|extended|instrumental|karaoke|mashup|sessions?|bootleg|shortened)\b|\b(?:mix|edit|slow|cover|demo|original|piano|short)$|^cover by\b/g;

// Recordings whose words or timing differ from the original one.
const ALTERED = {
  live: /\b(?:live (?:at|from|in|@|version|performance|session)|canli|konseri|concert|unplugged)\b|\blive$/,
  remix: /\b(?:remix|rmx|bootleg|mashup)\b/,
  acoustic: /\b(?:acoustic|akustik\w*|unplugged)\b|\bpiano(?: version)?$/,
  nightcore: /\bnightcore\b/,
  slowed: /\b(?:slowed|reverb)\b|\bslow$/,
  sped: /\b(?:sped|speed) up\b/,
  cover: /\bcover\b/,
  instrumental: /\b(?:instrumental|karaoke)\b/
};

// Uploads that are not one recording. Only consulted when no music service recognized them.
const TALK = /\b(?:interview|interviu|roportaj|podcast|vlog)\b/;
const NOT_MUSIC =
  /\b(?:sound effect|son dakika|walkaround|test drive|full (?:event|concert|performance)|behind the scenes|judges comments)\b|\bbackstage$/;
const LONG_UPLOAD_SECONDS = 15 * 60;
// YouTube allows 100 characters. The limit only bounds the work for malformed records.
const MAX_LENGTH = 400;
// Digital distributors that end up in the album field.
const DISTRIBUTOR = /^(?:distro ?kid|tunecore|cd ?baby|unitedmasters|ditto music|amuse)$/;

const NAME_SEPARATOR = /\s*[,，、]\s*|\s+[&+]\s+/;
const DASH = /\s+[-–—_]\s+|(?<=(?:^|\s)\p{L}[\p{L}'’]+)[-–—]\s+/u;
const LIVE_PLACE = /\blive\b|\btour\b|\bfest(?:ival)?\b|\bkonser|\s@\s?\S|\d@\S/i;
const NIGHTCORE = /^ni(?:gh?t|gth|ght)core$/;

// --- Text helpers ----------------------------------------------------------------------------

// Styled alphabets (𝙔𝙚𝙖𝙩) become plain letters. Full-width punctuation is part of many Japanese
// titles, so the text is not compatibility-normalized as a whole.
function tidy(value) {
  return String(value ?? '')
    .slice(0, MAX_LENGTH)
    .toWellFormed()
    .replace(/[\u{1D400}-\u{1D7FF}\u{1F130}-\u{1F189}\u24B6-\u24E9]/gu, (letter) =>
      letter.normalize('NFKC')
    )
    .normalize('NFC')
    .replace(/[\u200B-\u200F\u2060\uFEFF]/g, '')
    .trim();
}

function squeeze(value) {
  return value
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—_|•·,/]+(?=\s)|\s+[-–—_|•·/]+$|[\s,|]+$/g, '')
    .trim();
}

const BRACKETS = { '(': ')', '[': ']', '（': '）', '［': '］', '【': '】' };

function closingIndex(text, start) {
  let depth = 0;
  for (let index = start; index < text.length; index++) {
    if (text[index] === text[start]) depth++;
    else if (text[index] === BRACKETS[text[start]] && --depth === 0) return index;
  }
  return -1;
}

// "A (b (c)) d" -> { text: 'A ' }, { raw: '(b (c))', content: 'b (c)' }, { text: ' d' }
function readGroups(text) {
  const parts = [];
  let plain = '';
  for (let index = 0; index < text.length; index++) {
    const end = BRACKETS[text[index]] ? closingIndex(text, index) : -1;
    if (end < 0) {
      plain += text[index];
      continue;
    }
    if (plain) parts.push({ text: plain });
    plain = '';
    parts.push({ raw: text.slice(index, end + 1), content: text.slice(index + 1, end).trim() });
    index = end;
  }
  if (plain) parts.push({ text: plain });
  return parts;
}

// Splits on a separator that is not inside brackets.
function splitOutside(text, separator) {
  const pieces = [''];
  for (const part of readGroups(text)) {
    const [first, ...rest] = part.raw ? [part.raw] : part.text.split(separator);
    pieces[pieces.length - 1] += first;
    pieces.push(...rest);
  }
  return pieces;
}

// --- Annotations -----------------------------------------------------------------------------

// The recording version named by a bracket, without broadcaster names and upload details.
function versionLabel(content) {
  const reversed = content.match(/^(remix|mashup|cover)\s+by\b\.?\s*(.+)$/i);
  if (reversed)
    return `${reversed[2].trim()} ${reversed[1][0].toUpperCase()}${reversed[1].slice(1)}`;
  const kinds = (text) => normalizeText(text).match(VERSION) || [];
  const found = kinds(content);
  if (!found.length) return null;
  const text = normalizeText(content);
  // "HD Remastered Video" and "Original Video" are about the picture.
  if (PICTURE_QUALITY.test(text) && found.every((kind) => /^(?:remaster|original)/.test(kind)))
    return null;
  if (/\bexplicit\b/.test(text)) return 'Explicit Version';
  if (found.every((kind) => /^(?:live|canli|konseri|concert)$/.test(kind))) return 'Live';
  if (found.length === 1 && /^(?:akustik|acoustic|short)$/.test(found[0])) {
    const word = content.split(/\s+/).find((item) => normalizeText(item) === found[0]) || content;
    return word[0].toUpperCase() + word.slice(1);
  }
  const pieces = content.split(/\s*[|+,]\s*/);
  const kept = pieces.filter((piece) => kinds(piece).length || !UPLOAD.test(normalizeText(piece)));
  return kept.length === pieces.length ? content : kept.join(' + ');
}

function describeGroup(content) {
  const text = normalizeText(content);
  if (!text || text === 'explicit' || text === 'clean') return { kind: 'upload' };
  if (FEATURE.test(text)) return { kind: 'feature' };
  if (CREDIT.test(text)) return { kind: 'credit' };
  if (YEAR.test(text)) return { kind: 'year' };
  const label = versionLabel(content);
  if (label) return { kind: 'version', label };
  if (UPLOAD.test(text)) return { kind: 'upload' };
  return { kind: CONTEXT.test(text) ? 'context' : 'other' };
}

function splitNames(text, { joint = false } = {}) {
  return text
    .split(NAME_SEPARATOR)
    .flatMap((name) => (joint ? name.split(/\s+x\s+/i) : name))
    .map(squeeze)
    .filter(Boolean);
}

// Removes "feat. X" from unbracketed text. A duet partner is a full performer, not a guest.
function takeFeature(text) {
  const match = text.match(/(?:^|\s)(feat|ft|featuring|düet|duet)(?:[.:]\s*|\s+)(\S.*)$/i);
  if (!match) return { text, features: [], partners: [] };
  const names = splitNames(match[2]);
  const duet = /^d/i.test(match[1]);
  return {
    text: text.slice(0, match.index),
    features: duet ? [] : names,
    partners: duet ? names : []
  };
}

const TAIL_WORD =
  /^(?:official|offical|resmi|music|video|audio|lyrics?|visuali[sz]er|m ?v|clip|klip|hd|hq|4k|\d{3,4}p|sozleri|dance|special|song|only)$/;
const TAIL_ALONE = /^(?:lyrics?|m ?v|hd|hq|4k|\d{3,4}p|sozleri)$/;

// Drops a closing run such as "official video HD". Ordinary words ("Audio", "Dance") only count
// as part of such a run, never on their own.
function stripUploadTail(text) {
  const tokens = text
    .replace(/(\p{L})-(?=lyrics?\s*$)/iu, '$1 ')
    .split(/\s+/)
    .filter(Boolean);
  let length = tokens.length;
  while (length && TAIL_WORD.test(normalizeText(tokens[length - 1]))) length--;
  const run = tokens.slice(length).map(normalizeText);
  const label =
    run.some((word) => /^(?:official|offical|resmi)$/.test(word)) ||
    (run.length > 1 && run.some((word) => /^(?:video|audio)$/.test(word)));
  if (label) return tokens.slice(0, length).join(' ');
  length = tokens.length;
  while (length > 1 && TAIL_ALONE.test(normalizeText(tokens[length - 1]))) length--;
  return tokens.slice(0, length).join(' ');
}

// Separates a title from its annotations. Titles from a music service (structured) are already
// clean apart from explicit brackets, so their remaining words are never touched.
function readTitle(source, { structured = false } = {}) {
  const result = { versions: [], features: [], partners: [], contexts: [] };
  // A quoted version is an annotation too: Song "Original Version".
  const text = source.replace(/["“]([^"“”]+)["”]\s*$/, (quoted, content) =>
    versionLabel(content) ? `(${content})` : quoted
  );
  let title = '';
  let finished = false;
  let inFeature = false;
  for (const part of readGroups(text)) {
    if (part.text !== undefined) {
      const taken = takeFeature(part.text);
      result.features.push(...taken.features);
      result.partners.push(...taken.partners);
      inFeature = taken.features.length > 0;
      // What follows an "(Official Video)" label or a version is upload text.
      const label = result.versions.length && /\b(?:release|records|recordings)\s*$/i;
      if (!finished && !(label && label.test(part.text))) title += taken.text;
      continue;
    }
    const { kind, label } = describeGroup(part.content);
    if (kind === 'feature') {
      const names = splitNames(
        part.content.replace(/^(?:feat|ft|featuring|with|düet|duet)\b[.:]?\s*/i, '')
      );
      result[/^d/i.test(part.content) ? 'partners' : 'features'].push(...names);
    } else if (kind === 'version') {
      if (!result.versions.includes(label)) result.versions.push(label);
    } else if (kind === 'context') result.contexts.push(part.content);
    else if (kind === 'upload') finished ||= !structured && Boolean(title.trim());
    else if (kind === 'other' && !inFeature && !finished) title += part.raw;
    else if (structured && !inFeature) title += part.raw;
    if (kind !== 'other') title += ' ';
  }
  if (!structured) {
    title = title.replace(/\s+(?:dir(?:ected)?|shot|prod(?:uced)?)\b\.?\s+by\b.*$/i, '');
    const live = title.match(/^(.+?)\s+(?:live|canlı)\s*(?:@|at\b|from\b).*$/i);
    if (live) {
      title = live[1];
      result.versions.unshift('Live');
    }
    title = stripUploadTail(title);
  }
  result.title = squeeze(title);
  return result;
}

function withVersions(title, versions) {
  return [title, ...versions.map((version) => `(${version})`)].join(' ').trim();
}

function alteredKinds(title) {
  const text = normalizeText(title);
  const inside = readGroups(tidy(title))
    .filter((part) => part.raw)
    .map((part) => normalizeText(part.content));
  return Object.keys(ALTERED).filter(
    (kind) =>
      ALTERED[kind].test(text) ||
      inside.some(
        (content) => ALTERED[kind].test(content) || (kind === 'live' && /\blive\b/.test(content))
      )
  );
}

// --- Artists ---------------------------------------------------------------------------------

const isLatin = (value) => /\p{Script=Latin}/u.test(value);

function readArtists(source, directory) {
  const features = [];
  const aliases = [];
  let text = '';
  for (const part of readGroups(source)) {
    if (part.text !== undefined) {
      const taken = takeFeature(part.text);
      features.push(...taken.features, ...taken.partners);
      text += taken.text;
      continue;
    }
    const { kind } = describeGroup(part.content);
    if (kind === 'feature')
      features.push(
        ...splitNames(part.content.replace(/^(?:feat|ft|featuring|with)\b[.:]?\s*/i, ''))
      );
    else if (kind === 'other') aliases.push(part.content);
    text += ' ';
  }
  text = squeeze(text).replace(/(?<=\S)\s+(?:official|@\s?\S.*)$/i, '');
  // 愛探眼影(Aisagasu Eye Shadow): the romanized name is the one catalogues use.
  if (aliases[0] && isLatin(aliases[0]) && !isLatin(text)) text = aliases.shift();
  text = stripUploadTail(text);
  // "A x B" is a duo's own name as often as a credit; a known member settles it.
  const names = splitNames(text).flatMap((name) => {
    const members = splitNames(name, { joint: true });
    const separate = members.length > 1 && !directory?.has(name);
    return separate && members.some((member) => directory?.has(member)) ? members : name;
  });
  return { names: directory?.has(text) ? [text] : names, features, aliases };
}

// Artist names already known to the library, so a title can be read in the right direction.
function createArtistDirectory(artists) {
  const names = new Set();
  const byId = new Map();
  for (const { id, name } of artists) {
    names.add(compact(name));
    // Character songs list the group before its voice actors: "Group Singer（CV：…）".
    if (/[（(]CV/.test(name)) names.add(compact(name.split(/\s/)[0]));
    if (id && accents(name) > accents(byId.get(id) || '')) byId.set(id, name);
  }
  names.delete('');
  const has = (name) => names.has(compact(name));
  return {
    has,
    // The accented spelling of the same channel ("Gulsen" -> "Gülşen"), if the library has one.
    spelling({ id, name }) {
      const known = byId.get(id);
      return known && compact(known) === compact(name) ? richer(name, known) : name;
    },
    // Length in words of the longest known artist that text starts with.
    prefix(text) {
      const tokens = text.split(/\s+/);
      for (let length = Math.min(5, tokens.length - 1); length > 0; length--)
        if (has(tokens.slice(0, length).join(' '))) return length;
      return 0;
    }
  };
}

function accents(name) {
  return (
    name
      .toLowerCase()
      .normalize('NFC')
      .replace(/\u0307/g, '')
      .match(/[^\x20-\x7e]/g) || []
  ).length;
}

// Of two spellings of one name, the one that kept its accents and spaces.
function richer(name, other) {
  if (accents(other) !== accents(name)) return accents(other) > accents(name) ? other : name;
  return wordsOf(other).length > wordsOf(name).length ? other : name;
}

// FERG / A$AP Ferg, FELICIA / Felicia Eriksson
function sameArtist(left, right) {
  if (compact(left) === compact(right)) return true;
  const [a, b] = [wordsOf(left), wordsOf(right)];
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return short.length > 0 && short.every((word) => long.includes(word));
}

// --- Video titles ----------------------------------------------------------------------------

const EMPTY = {
  title: '',
  versions: [],
  names: [],
  features: [],
  partners: [],
  aliases: [],
  contexts: [],
  alternatives: []
};

function prepareVideoTitle(raw) {
  return tidy(raw)
    .replace(/\.(?:webm|mp3|mp4|m4a|opus|ogg|mkv)$/i, '')
    .replace(/(?![©®™#*\d])\p{Extended_Pictographic}|\p{Regional_Indicator}|[\uFE0F♪♫♬]/gu, '')
    .replace(/\*\*\s*([^*]+?)\s*\*\*/g, '($1)')
    .replace(/(\s)#(?!\d+(?:\s|$))[\p{L}\p{N}_]+/gu, '$1')
    .trim();
}

function saysNothing(text) {
  const { title, versions } = readTitle(text);
  return (!normalizeText(title) && !versions.length) || YEAR.test(normalizeText(text));
}

function build(titleText, artistText, directory, extra = {}) {
  const title = readTitle(titleText);
  const artist = readArtists(artistText, directory);
  return {
    ...EMPTY,
    ...title,
    ...extra,
    versions: [...new Set([...title.versions, ...(extra.versions || [])])],
    contexts: [...title.contexts, ...(extra.contexts || [])],
    names: artist.names,
    features: [...title.features, ...artist.features],
    aliases: artist.aliases
  };
}

// Artist "Title" rest, Artist「Title」rest
function readQuoted(source, directory) {
  // Quotes inside brackets belong to the annotation.
  const text = readGroups(source)
    .map((part) => part.text ?? part.raw.replace(/[「」『』“”"]/g, ' '))
    .join('');
  const match =
    text.match(/^([^「『“"]+?)\s*(?:「(.+?)」|『(.+?)』|“(.+?)”|"(.+?)")\s*(.*)$/) ||
    text.match(/^(.+?)\s['‘’](.+?)['’](?=\s|$)()()()\s*(.*)$/);
  if (!match || /[:：]/.test(match[1])) return null;
  const title = match.slice(2, 6).find(Boolean);
  const rest = match[6];
  if (saysNothing(match[1]) || !title) return null;
  return build(title, match[1], directory, {
    versions: LIVE_PLACE.test(rest) ? ['Live'] : []
  });
}

function readPair(parts, directory) {
  const [left, ...others] = parts;
  let right = others.join(' - ');
  if (NIGHTCORE.test(compact(left))) {
    // Nightcore - Title (Original artist)
    const credit = right.match(/^(.+?)\s*\(([^()]+)\)$/);
    const named = credit && describeGroup(credit[2]).kind === 'other';
    if (named) right = credit[1];
    return build(right, named ? credit[2] : '', directory, { versions: ['Nightcore'] });
  }
  if (CONTEXT.test(normalizeText(left))) return build(right, '', directory, { contexts: [left] });
  const credit = right.match(/^(mashup|remix|cover)\s+by\s+(.+)$/i);
  if (credit) return build(left, credit[2], directory, { versions: [credit[1]] });

  // A release after a slash: Artist - Title / Album (Official Audio)
  const alternatives = [];
  const slash = splitOutside(right, /\s+\/\s+/);
  if (slash.length === 2 && !saysNothing(slash[0])) {
    alternatives.push({ title: readTitle(slash.join(' / ')).title, artist: null });
    right = slash[0];
  }
  const artist = readArtists(left, directory);
  const other = readArtists(readTitle(right).title, directory);
  const known = (names) => Boolean(directory) && names.some((name) => directory.has(name));
  if (!known(artist.names) && known(other.names)) return build(left, right, directory);
  const result = build(right, left, directory, { alternatives });
  // Without a known name either order is possible; the search may try the other one.
  if (!known(artist.names) && !slash[1])
    alternatives.push({ title: readTitle(left).title, artist: other.names.join(', ') });
  return result;
}

function readSegment(text, directory) {
  const dashed = splitOutside(text, DASH).map((part) => part.trim());
  const parts = dashed.filter((part, index) => index === 0 || !saysNothing(part));
  // "Artist - 2002" is a title, not a release year.
  if (
    parts.length === 1 &&
    dashed.length === 2 &&
    YEAR.test(normalizeText(readTitle(dashed[1]).title))
  )
    parts.push(dashed[1]);
  if (parts.length > 1 && normalizeText(parts[0])) return readPair(parts, directory);

  const quoted = readQuoted(text, directory);
  if (quoted) return quoted;

  const spaced = text.split(/\s{2,}/).filter(Boolean);
  if (
    dashed.length === 1 &&
    spaced.length > 1 &&
    !/[([]/.test(text) &&
    wordsOf(spaced[0]).length <= 4
  )
    return build(spaced[1], spaced[0], directory);

  // Title / Artist is the usual order of Japanese uploads.
  const slash = splitOutside(text, /\s+[/／]\s+/);
  if (slash.length === 2) {
    const known = (value) => directory?.has(readTitle(value).title) || false;
    const live = LIVE_PLACE.test(slash[1]) ? directory?.prefix(slash[1]) || 0 : 0;
    if (live)
      return build(slash[0], slash[1].split(/\s+/).slice(0, live).join(' '), directory, {
        versions: ['Live']
      });
    if (known(slash[0])) return build(slash[1], slash[0], directory);
    if (known(slash[1]) || /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(text))
      return build(slash[0], readTitle(slash[1]).title, directory);
  }

  const colon = text.match(/^([^:]{2,}):\s+(.+)$/);
  if (
    colon &&
    (directory?.has(colon[1]) ||
      readGroups(colon[2]).some(
        (part) => part.raw && describeGroup(part.content).kind === 'upload'
      ))
  )
    return build(colon[2], colon[1], directory);

  // Artist & Artist-Title
  const tight = text.match(/^([^-]*\s[&,]\s?[^-]*\p{L})-(\p{Lu}[^-]*)$/u);
  if (tight) return build(tight[2], tight[1], directory);

  const by = text.match(/^(\S+\s.*?)\s+by\s+(\p{Lu}\S*\s\S.*)$/u);
  if (by) return build(by[1], by[2], directory);

  const prefix = directory?.prefix(text) || 0;
  const tokens = text.split(/\s+/);
  const rest = tokens.slice(prefix).join(' ');
  const concert = rest.match(/^\S+\s+konseri\s+(.+)$/i);
  if (prefix && concert)
    return build(concert[1], tokens.slice(0, prefix).join(' '), directory, { versions: ['Live'] });
  // One-word artists are often ordinary words, so only full names are split without a separator.
  if (prefix > 1 && !saysNothing(rest))
    return build(rest, tokens.slice(0, prefix).join(' '), directory);
  return { ...EMPTY, ...readTitle(text) };
}

function readVideoTitle(raw, directory) {
  let text = prepareVideoTitle(raw);
  const contexts = [];
  const versions = [];
  // Leading labels: [MV], [LIVE STAGE], 【Series】
  for (let match; (match = text.match(/^\s*(?:\[([^\]]*)\]|【([^】]*)】)\s*(?=\S)/)); ) {
    const content = match[1] ?? match[2];
    if (LIVE_PLACE.test(content)) versions.push('Live');
    contexts.push(content);
    text = text.slice(match[0].length);
  }
  const segments = splitOutside(text, /\s*[|｜]+\s*/).filter((segment) => normalizeText(segment));
  if (!segments.length) return { ...EMPTY, contexts };

  let result = readSegment(segments[0], directory);
  let dropped = segments.slice(1);
  if (!result.names.length && dropped.length) {
    const usable = dropped.filter((segment) => !saysNothing(segment));
    const performer = usable.find((segment) => directory?.has(segment));
    const describesUpload = UPLOAD.test(normalizeText(segments[0]));
    const others = usable.filter((segment) => segment !== performer);
    // Series ... Lyrics | Title | Artist
    if (performer && describesUpload && !splitOutside(segments[0], DASH)[1] && others.length)
      result = build(others[0], performer, directory);
    // Artist | Title (Official Video)
    else if (usable.length === 1 && !describesUpload && UPLOAD.test(normalizeText(usable[0])))
      result = build(usable[0], segments[0], directory);
    // Title - Official Video | Film | Singer, Singer
    else {
      const credits = usable.find((segment) => splitNames(segment).length > 1);
      if (credits && describesUpload) result = { ...result, names: splitNames(credits) };
    }
    dropped = dropped.filter((segment) => segment !== performer);
  }
  if (dropped.some((segment) => LIVE_PLACE.test(segment))) versions.push('Live');
  const all = [...new Set([...result.versions, ...versions])];
  return { ...result, versions: all, contexts: [...result.contexts, ...contexts, ...dropped] };
}

// --- Identity --------------------------------------------------------------------------------

const isCensored = (title) => /\*{2,}|\p{L}\*+\p{L}/u.test(title);

// Combines a music service's metadata with the title of the video it was found for. The service
// can match another version of the song, or name a label or uploader as the artist.
function reconcile(track, video, directory) {
  const performers = (
    track.artists?.length ? track.artists : [{ id: null, name: track.artist }]
  ).map((artist) => directory?.spelling(artist) || artist.name);
  const mentions = compact(tidy(track.videoTitle));
  const alternatives = [];

  // Title. The service sometimes returns the whole video title.
  let source = splitOutside(tidy(track.title), /\s*[|｜]\s*/)[0];
  const halves = splitOutside(source, DASH);
  const videoHalves = splitOutside(prepareVideoTitle(track.videoTitle), DASH);
  if (halves.length > 1 && videoHalves.length > 1) {
    const sameStart = compact(halves[0]) === compact(videoHalves[0]);
    const rest = halves.slice(1).join(' - ');
    const titleFirst = compact(readTitle(rest).title) === compact(performers.join(' '));
    if (sameStart) source = titleFirst ? halves[0] : rest;
  }
  const own = readTitle(source, { structured: true });
  if (isCensored(own.title) && video.title && !isCensored(video.title)) own.title = video.title;

  const videoKinds = alteredKinds(withVersions(tidy(track.videoTitle), video.versions));
  // Only a video that names its artist describes itself well enough to contradict a version.
  const removed = own.versions.filter(
    (version) =>
      video.names.length && alteredKinds(`(${version})`).some((kind) => !videoKinds.includes(kind))
  );
  const versions = own.versions.filter((version) => !removed.includes(version));
  const present = normalizeText(withVersions(own.title, versions));
  for (const version of video.versions) {
    const kinds = normalizeText(version).match(VERSION) || [normalizeText(version)];
    if (!kinds.some((kind) => present.includes(kind.replace(/ed$/, '')))) versions.push(version);
  }
  const title = withVersions(own.title, versions);

  // Artists. Names the video only mentions as a series, game or duo alias are not performers.
  const context = compact(video.contexts.join(' '));
  const aliases = video.aliases.map(compact);
  let names = performers.filter((name) => {
    const key = compact(name);
    if (video.names.some((other) => sameArtist(name, other))) return true;
    return !(aliases.includes(key) || (video.names.length && context.includes(key)));
  });
  const credited = video.names.flatMap((name) =>
    performers.some((performer) => compact(performer) === compact(name))
      ? name
      : splitNames(name, { joint: true })
  );
  const matches = (name) => names.some((other) => sameArtist(name, other));
  const mentioned = names.some(
    (name) =>
      matches(name) &&
      (mentions.includes(compact(name)) || credited.some((other) => sameArtist(name, other)))
  );
  const comparable = credited.some(isLatin) === names.some(isLatin);
  if (credited.length && (!names.length || (!mentioned && comparable))) {
    // The service credits someone the video never names.
    if (compact(video.title) === compact(own.title) || !mentions.includes(compact(own.title))) {
      alternatives.push({ title, artist: names.join(', ') });
      names = credited;
    }
  } else {
    names = names.map((name) => {
      const spelled = credited.find((other) => compact(other) === compact(name));
      return spelled ? richer(name, spelled) : name;
    });
    const partners = [...(credited.length > 1 ? credited : []), ...video.partners];
    if (partners.length && mentioned) names.push(...partners.filter((name) => !matches(name)));
  }

  const album = String(track.album || '').trim();
  const foreign =
    DISTRIBUTOR.test(normalizeText(album)) ||
    removed.some((version) => compact(album).includes(compact(version)));
  return { title, artist: names.join(', '), album: foreign ? '' : album, alternatives };
}

// Old filename parsing stored "<video id>_<start of the title>" as the ID of some local files.
function localFileTitle(track) {
  const start = /^[A-Za-z0-9_-]{11}_(.+)$/.exec(track?.id || '')?.[1];
  const end = String(track?.videoTitle ?? track?.title ?? '');
  return start && /\.\w{3,4}$/.test(end) ? `${start.replace(/_/g, ' ')} ${end}` : null;
}

function readIdentity(track, directory) {
  const title = tidy(track?.title);
  const artist = tidy(track?.artist).replace(/\s+-\s+Topic$/i, '');
  const album = String(track?.album || '').trim();
  if (track?.videoTitle !== undefined && artist) {
    // Without a named source the metadata was entered or corrected by hand.
    if (track.metadataSource !== 'youtube-music') return { title, artist, album };
    return reconcile(track, readVideoTitle(track.videoTitle, directory), directory);
  }

  const raw = localFileTitle(track) || title;
  const text = normalizeText(raw);
  const video = readVideoTitle(raw, directory);
  if (
    !artist &&
    (NOT_MUSIC.test(text) ||
      (TALK.test(text) && !video.names.length) ||
      (Number(track?.duration) > LONG_UPLOAD_SECONDS &&
        !video.names.length &&
        !video.contexts.length))
  )
    return { title: '', artist: '', album };

  const full = withVersions(video.title, video.versions);
  const credited = [...video.names, ...video.partners].join(', ');
  const agrees =
    !artist ||
    (credited &&
      (compact(artist).includes(compact(credited)) || compact(credited).includes(compact(artist))));
  if (agrees)
    return { title: full, artist: credited || artist, album, alternatives: video.alternatives };
  // A trusted artist the title does not mention: keep the title as it is, minus upload labels.
  const kept = readTitle(prepareVideoTitle(raw));
  return { title: withVersions(kept.title, kept.versions), artist, album };
}

// The identity, plus other readings of the same input that a search may fall back to.
function analyzeTrackIdentity(track, directory) {
  const { alternatives = [], title, artist, album } = readIdentity(track, directory);
  return {
    identity: { title, artist, album, duration: Number(track?.duration) || null },
    alternatives: alternatives.map((other) => ({
      title: other.title,
      artist: other.artist ?? artist
    }))
  };
}

function parseTrackIdentity(track, directory) {
  return analyzeTrackIdentity(track, directory).identity;
}

// The song title alone, for comparing two catalogues' names of it: no version, guest or credit.
function baseTitle(title) {
  const text = readTitle(title, { structured: true })
    .title.replace(/\s*[([](?:prod|produced)\b[^)\]]*[)\]]/gi, '')
    .trim();
  const tokens = text.split(/\s+/);
  while (
    tokens.length > 1 &&
    /^(?:remix|version|versiyon|mix|edit|original|orjinal|live|acoustic|akustik|nightcore|slowed|remaster(?:ed)?|extended|radio|)$/.test(
      normalizeText(tokens.at(-1))
    )
  )
    tokens.pop();
  return tokens.length === text.split(/\s+/).length ? text : squeeze(tokens.join(' '));
}

module.exports = {
  alteredKinds,
  analyzeTrackIdentity,
  baseTitle,
  createArtistDirectory,
  parseTrackIdentity,
  readTitle,
  sameArtist,
  splitNames,
  tidy
};
