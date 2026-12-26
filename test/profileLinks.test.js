const test = require('node:test');
const assert = require('node:assert/strict');
const { artistCredits, artistProfileUrl, uploaderProfileUrl } = require('../src/core/profileLinks');
const {
  formatArtists,
  formatTrackLinks,
  formatTrackList,
  markdownLink
} = require('../src/utils/discordText');
const { buildPlayerPayload } = require('../src/services/playerUiService');
const { openDatabase } = require('../src/database/database');
const { TrackRepository } = require('../src/database/trackRepository');
const { records, toTrack } = require('../scripts/lib/lyricsRegression');

const TARKAN = 'UCQm-Fc8TAF3c1hJffBPjxgw';
const OZAN = 'UCquSzziknW9cCHL-V_Zt8Vg';
const music = (id) => `https://music.youtube.com/channel/${id}`;

test('artist URLs need a valid channel ID or a trusted provider URL', () => {
  assert.equal(artistProfileUrl({ id: TARKAN, name: 'Tarkan' }), music(TARKAN));
  for (const id of [
    null,
    undefined,
    '',
    'UCshort',
    `${TARKAN}x`,
    'MPREb_abcdefghijk',
    `MPLA${TARKAN}`,
    'FEmusic_home',
    'VLPLabc',
    '@tarkan',
    'Tarkan',
    `${TARKAN.slice(0, 23)})`,
    42,
    {}
  ])
    assert.equal(artistProfileUrl({ id, name: 'Tarkan' }), null, String(id));
  assert.equal(artistProfileUrl({ url: `${music(OZAN)}?si=1`, id: TARKAN }), music(OZAN));
  for (const url of [
    `https://evil.example/channel/${OZAN}`,
    `https://music.youtube.com.evil.example/channel/${OZAN}`,
    `https://user@music.youtube.com/channel/${OZAN}`,
    `javascript:alert(1)//channel/${OZAN}`,
    'https://music.youtube.com/watch?v=abc',
    'https://music.youtube.com/browse/MPREb_x',
    'nonsense'
  ])
    assert.equal(artistProfileUrl({ url, id: TARKAN }), music(TARKAN), url);
  assert.equal(artistProfileUrl(null), null);
});

test('uploader URLs point to YouTube and stay apart from the artist', () => {
  const channel = `https://www.youtube.com/channel/${OZAN}`;
  assert.equal(uploaderProfileUrl({ uploaderId: OZAN }), channel);
  assert.equal(uploaderProfileUrl({ uploaderUrl: `http://youtube.com/channel/${OZAN}/` }), channel);
  assert.equal(
    uploaderProfileUrl({ uploaderUrl: 'https://www.youtube.com/@NetdMuzik' }),
    'https://www.youtube.com/@NetdMuzik'
  );
  assert.equal(uploaderProfileUrl({ uploader: 'netd müzik', uploaderId: '@netd' }), null);
  assert.equal(uploaderProfileUrl({ uploaderUrl: 'https://www.youtube.com/watch' }), null);

  const track = { title: 'Song', artist: 'Tarkan', uploader: 'netd müzik', uploaderId: OZAN };
  assert.equal(
    formatTrackLinks(track),
    'Tarkan – Song',
    'the uploader is not linked as the artist'
  );
  // Even an uploader with the artist's name is no evidence for the artist's profile.
  assert.equal(formatTrackLinks({ ...track, uploader: 'Tarkan' }), 'Tarkan – Song');
  assert.equal(
    formatTrackLinks({ title: 'Song', uploader: 'netd müzik', uploaderId: OZAN }),
    'Song'
  );
});

test('each artist gets their own link', () => {
  const track = {
    title: 'Song_1 [x]',
    artist: 'Tarkan, No Id, Ozan',
    artists: [
      { id: TARKAN, name: 'Tarkan' },
      { id: null, name: 'No Id' },
      { id: OZAN, name: 'Ozan' }
    ]
  };
  assert.equal(formatArtists(track), `[Tarkan](${music(TARKAN)}), No Id, [Ozan](${music(OZAN)})`);
  // Message content suppresses link previews.
  assert.equal(
    formatTrackLinks(track),
    `[Tarkan](<${music(TARKAN)}>), No Id, [Ozan](<${music(OZAN)}>) – Song\\_1 \\[x\\]`
  );
  // Names may contain commas; corrected names do not inherit a stored profile.
  const comma = {
    artist: 'Tyler, The Creator',
    artists: [{ id: OZAN, name: 'Tyler, The Creator' }]
  };
  assert.deepEqual(artistCredits(comma), [{ name: 'Tyler, The Creator', url: music(OZAN) }]);
  assert.equal(
    formatArtists({ ...track, artist: 'Someone, Ozan' }),
    `Someone, [Ozan](${music(OZAN)})`
  );
  assert.equal(formatArtists({ artist: 'Plain' }), 'Plain');
  assert.equal(formatArtists({}), '');
});

test('names and URLs cannot break out of a link', () => {
  const name = '](https://evil.example) *x* [y';
  const text = formatArtists({ artist: name, artists: [{ id: TARKAN, name }] });
  assert.equal(text, `[\\](https://evil.example) \\*x\\* \\[y](${music(TARKAN)})`);
  assert.equal(markdownLink('a', 'https://x.example/(b)'), '[a](https://x.example/%28b%29)');
  for (const url of ['javascript:alert(1)', 'https://x.example/a b', 'https://x.example/>', null])
    assert.equal(markdownLink('a', url), 'a');
});

test('the player links every artist in the description but not in the footer', () => {
  const track = {
    title: 'Aşk',
    artist: 'Tarkan, Ozan',
    artists: [
      { id: TARKAN, name: 'Tarkan' },
      { id: OZAN, name: 'Ozan' }
    ],
    videoTitle: 'Video',
    url: 'https://www.youtube.com/watch?v=bpOSxM0rNPM'
  };
  const embed = buildPlayerPayload({
    guildId: 'g',
    currentTrack: track,
    queue: [track]
  }).embeds[0].toJSON();
  assert.equal(embed.description, `*[Tarkan](${music(TARKAN)}), [Ozan](${music(OZAN)})*`);
  assert.equal(embed.footer.text, 'Up Next: Tarkan, Ozan – Aşk');
  const many = Array.from({ length: 40 }, (_, index) => ({ id: TARKAN, name: `Artist ${index}` }));
  const crowded = { ...track, artists: many, artist: many.map(({ name }) => name).join(', ') };
  const { description } = buildPlayerPayload({
    guildId: 'g',
    currentTrack: crowded,
    queue: []
  }).embeds[0].toJSON();
  assert.ok(description.length <= 1026, String(description.length));
});

test('long queues lose links before they lose tracks', () => {
  const track = {
    title: 'x'.repeat(60),
    artist: 'Tarkan',
    artists: [{ id: TARKAN, name: 'Tarkan' }]
  };
  const list = formatTrackList(Array(15).fill(track), 1900);
  assert.equal(list.shown, 15);
  assert.ok(list.text.length <= 1900);
  assert.ok(list.text.startsWith('1. [Tarkan]('));
  assert.ok(list.text.split('\n').at(-1).startsWith('15. Tarkan – '));
  const long = formatTrackList(Array(15).fill({ title: 'y'.repeat(400) }), 1900);
  assert.ok(long.shown < 15 && long.text.length <= 1900);
});

test('stored artist IDs link the existing library without new requests', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const repository = new TrackRepository(db);
  repository.insertMany(records.map((record) => ({ ...toTrack(record), titleSan: record.id })));
  repository.save({
    id: 'abcdefghijk',
    title: 'New',
    uploader: 'Label',
    uploaderId: OZAN,
    uploaderUrl: null
  });
  const tracks = repository.list();
  const artists = tracks.flatMap((track) => track.artists || []);
  assert.equal(artists.length, 582);
  assert.ok(artists.every((artist) => artistProfileUrl(artist)));
  assert.ok(
    tracks
      .filter((track) => track.artist)
      .every((track) => artistCredits(track).every(({ url }) => url))
  );
  // Older records have no uploader; new ones keep it without a schema change.
  assert.equal(tracks.filter((track) => uploaderProfileUrl(track)).length, 1);
});
