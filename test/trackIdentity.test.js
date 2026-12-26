const test = require('node:test');
const assert = require('node:assert/strict');
const {
  analyzeTrackIdentity,
  createArtistDirectory,
  parseTrackIdentity
} = require('../src/core/trackIdentity');

// None of these titles are part of the annotated library.
const directory = createArtistDirectory([
  { id: null, name: 'Tyler, The Creator' },
  { id: null, name: 'Simon & Garfunkel' },
  { id: null, name: 'David Bowie' },
  { id: null, name: 'Hepsi' },
  { id: null, name: 'Sezen Aksu' }
]);
const read = (title, extra) => {
  const identity = parseTrackIdentity({ title, duration: 200, ...extra }, directory);
  return [identity.artist, identity.title];
};

function check(cases) {
  for (const [title, ...expected] of cases) assert.deepEqual(read(title), expected, title);
}

test('upload annotations are removed and real title words are kept', () => {
  check([
    [
      'Queen & David Bowie - Under Pressure (Official Lyric Video)',
      'Queen, David Bowie',
      'Under Pressure'
    ],
    ['a-ha - Take On Me (Official 4K Video)', 'a-ha', 'Take On Me'],
    ['Linkin Park - Numb (Official Music Video) [4K UPGRADE] – Linkin Park', 'Linkin Park', 'Numb'],
    ['Eminem - Without Me [Clean]', 'Eminem', 'Without Me'],
    ['Someone - Something OFFICIAL VIDEO HD', 'Someone', 'Something'],
    ['The Buggles - Video Killed The Radio Star', 'The Buggles', 'Video Killed The Radio Star'],
    ['Lana Del Rey - Video Games', 'Lana Del Rey', 'Video Games'],
    ['Oasis - Live Forever (Official HD Remastered Video)', 'Oasis', 'Live Forever'],
    ['Prince - 1999 (Official Music Video)', 'Prince', '1999'],
    ['Blur - Song 2', 'Blur', 'Song 2'],
    [
      'Bonnie Tyler - Holding Out for a Hero (from "Footloose")',
      'Bonnie Tyler',
      'Holding Out for a Hero'
    ],
    [
      'Bryan Adams - (Everything I Do) I Do It For You',
      'Bryan Adams',
      '(Everything I Do) I Do It For You'
    ]
  ]);
});

test('guests are removed, joint artists are kept', () => {
  check([
    ['deadmau5 - Ghosts \'n\' Stuff ft. Rob Swire', 'deadmau5', 'Ghosts \'n\' Stuff'],
    ['Rihanna - Work (Explicit) ft. Drake', 'Rihanna', 'Work'],
    ['Tyler, The Creator - See You Again (Audio)', 'Tyler, The Creator', 'See You Again'],
    ['Simon & Garfunkel - Mrs. Robinson (Audio)', 'Simon & Garfunkel', 'Mrs. Robinson'],
    // A known member splits "x"; otherwise it may be a duo's name.
    ['David Bowie x Someone - Song', 'David Bowie, Someone', 'Song'],
    ['Foo x Bar - Song', 'Foo x Bar', 'Song']
  ]);
});

test('recording versions survive', () => {
  check([
    ['Radiohead - Creep (Acoustic)', 'Radiohead', 'Creep (Acoustic)'],
    ['Coldplay - Yellow - Live at Glastonbury', 'Coldplay', 'Yellow (Live)'],
    [
      'The Weeknd - Blinding Lights (Slowed + Reverb) [HD]',
      'The Weeknd',
      'Blinding Lights (Slowed + Reverb)'
    ],
    [
      'Taylor Swift - Love Story (Taylor\'s Version)',
      'Taylor Swift',
      'Love Story (Taylor\'s Version)'
    ],
    ['Nightcore - Some Song', '', 'Some Song (Nightcore)'],
    ['Sia - Cheap Thrills (Cover by J.Fla)', 'Sia', 'Cheap Thrills (J.Fla Cover)'],
    ['Daft Punk - One More Time (Slow Down)', 'Daft Punk', 'One More Time (Slow Down)']
  ]);
});

test('title order, scripts and separators', () => {
  check([
    ['Heroes - David Bowie', 'David Bowie', 'Heroes'],
    ['米津玄師 MV「Lemon」', '米津玄師', 'Lemon'],
    ['PSY - GANGNAM STYLE M/V', 'PSY', 'GANGNAM STYLE'],
    ['𝘼𝙧𝙩𝙞𝙨𝙩 - 𝙎𝙤𝙣𝙜', 'Artist', 'Song'],
    ['Sezen Aksu Gülümse', 'Sezen Aksu', 'Gülümse'],
    // One-word artist names are ordinary words too.
    ['Hepsi Senin Mi?', '', 'Hepsi Senin Mi?'],
    ['Stand by Me', '', 'Stand by Me']
  ]);
  assert.deepEqual(analyzeTrackIdentity({ title: 'Foo - Bar' }).alternatives, [
    { title: 'Foo', artist: 'Bar' }
  ]);
});

const resolved = (videoTitle, title, artists, extra) => {
  const identity = parseTrackIdentity(
    {
      title,
      artist: artists.join(', '),
      artists: artists.map((name) => ({ id: null, name })),
      videoTitle,
      metadataSource: 'youtube-music',
      ...extra
    },
    directory
  );
  return [identity.artist, identity.title, identity.album];
};

test('structured metadata is checked against the video title', () => {
  // A label or uploader channel is not the performer.
  assert.deepEqual(resolved('Real Act - Hit (Official Video)', 'Hit', ['Big Label']), [
    'Real Act',
    'Hit',
    ''
  ]);
  // A version the video does not mention belongs to another recording, and so does its album.
  assert.deepEqual(
    resolved('Act - Hit (Official Video)', 'Hit (Live)', ['Act'], { album: 'Hit (Live)' }),
    ['Act', 'Hit', '']
  );
  // Radio edits and mixes are how the service names the same recording.
  assert.deepEqual(resolved('Act - Hit', 'Hit (Radio Edit)', ['Act']), [
    'Act',
    'Hit (Radio Edit)',
    ''
  ]);
  assert.deepEqual(resolved('Act - Hit (Live at Home)', 'Hit', ['Act']), ['Act', 'Hit (Live)', '']);
  assert.deepEqual(resolved('Act & Pal - Hit', 'Hit', ['Act']), ['Act, Pal', 'Hit', '']);
  // Romanized names cannot be compared and are kept.
  assert.deepEqual(resolved('歌手「曲」MV', '曲', ['Kashu']), ['Kashu', '曲', '']);
  assert.deepEqual(resolved('Hit', 'Hit', ['Act']), ['Act', 'Hit', '']);
});

test('manual corrections are never second-guessed', () => {
  assert.deepEqual(
    parseTrackIdentity({
      title: 'My Title',
      artist: 'My Artist',
      videoTitle: 'Other - Thing',
      duration: 9
    }),
    { title: 'My Title', artist: 'My Artist', album: '', duration: 9 }
  );
});

test('local files, non-music and unusable titles', () => {
  assert.deepEqual(
    read('feat. Guest (Official Audio).webm', { id: 'abcdefghijk_Some_Act_-_Some_Song' }),
    ['Some Act', 'Some Song']
  );
  for (const title of ['Interview with a band', 'Laser Sound Effect', '', '()', '🔥🔥', ' - - '])
    assert.deepEqual(read(title), ['', ''], title);
  assert.deepEqual(read('Interview - Song'), ['Interview', 'Song']);
  for (const title of [undefined, null, 5, {}]) assert.equal(typeof read(title)[1], 'string');
});

test('malformed titles cannot stall the bot', () => {
  const started = performance.now();
  for (const text of [
    '(['.repeat(9000),
    'a - '.repeat(9000),
    ' '.repeat(50000) + 'x',
    '「'.repeat(9000)
  ])
    read(text);
  assert.ok(performance.now() - started < 1000);
});
