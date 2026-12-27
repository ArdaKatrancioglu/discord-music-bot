const test = require('node:test');
const assert = require('node:assert/strict');
const { selectSong } = require('../src/core/musicSearch');
const { YouTubeMusicResolver } = require('../src/core/youtubeMusicMetadata');

const song = (artist, title, extra) => ({
  musicId: `${title}-----------`.slice(0, 11),
  title,
  artist,
  artists: artist.split(', ').map((name) => ({ id: null, name })),
  album: 'Album',
  ...extra
});
const pick = async (query, songs) => {
  const { track, reason } = await selectSong(query, songs);
  return track ? `${track.artist} | ${track.title}` : reason;
};
async function check(cases) {
  for (const [query, songs, expected] of cases)
    assert.equal(await pick(query, songs), expected, query);
}

test('songs are found by any natural wording', async () => {
  const dudu = [song('Tarkan', 'Dudu'), song('Tarkan', 'Şımarık')];
  await check([
    ['tarkan dudu', dudu, 'Tarkan | Dudu'],
    ['Dudu - Tarkan', dudu, 'Tarkan | Dudu'],
    ['dudu by tarkan official video', dudu, 'Tarkan | Dudu'],
    ['tarkan simarik', dudu, 'Tarkan | Şımarık'],
    ['tarkna simarik', dudu, 'Tarkan | Şımarık'],
    ['TARKAN - Dudu (Official Music Video) | Label Records', dudu, 'Tarkan | Dudu'],
    ['tarkan', dudu, 'Tarkan | Dudu'],
    ['damla damla', [song('Aynur Aydın', 'Damla Damla')], 'Aynur Aydın | Damla Damla'],
    [
      'fe!n travis scott playboi carti',
      [song('Travis Scott', 'FE!N (feat. Playboi Carti)')],
      'Travis Scott | FE!N (feat. Playboi Carti)'
    ],
    ['kda popstars', [song('K/DA', 'POP/STARS')], 'K/DA | POP/STARS']
  ]);
});

test('unrelated songs of the same artist or name are refused', async () => {
  await check([
    ['tarkan dudu', [song('Tarkan', 'Şımarık')], 'no-match'],
    ['tarkan dudu', [song('Someone', 'Dudu')], 'no-match'],
    [
      'metallica one',
      [song('Metallica', 'One More Time'), song('Metallica', 'One')],
      'Metallica | One'
    ],
    ['hello darkness my old friend', [song('Adele', 'Hello')], 'no-match'],
    ['anything', [], 'no-results'],
    ['!!!', [song('A', 'B')], 'no-match']
  ]);
});

test('ambiguous titles follow the provider order', async () => {
  const songs = [song('Artist One', 'Halo'), song('Artist Two', 'Halo')];
  await check([
    ['halo', songs, 'Artist One | Halo'],
    ['halo artist two', songs, 'Artist Two | Halo'],
    ['stronger', [song('X', 'Stronger Than Ever'), song('Y', 'Stronger')], 'Y | Stronger']
  ]);
});

test('a requested version is never replaced by another recording', async () => {
  const studio = song('Muse', 'Hysteria');
  const live = song('Muse', 'Hysteria (Live at Wembley)');
  for (const version of [
    'live',
    'remix',
    'cover',
    'acoustic',
    'akustik',
    'nightcore',
    'slowed',
    'sped up',
    'karaoke',
    'canlı',
    '(Live)'
  ])
    assert.equal(await pick(`muse hysteria ${version}`, [studio]), 'version-unavailable', version);
  await check([
    ['muse hysteria live', [studio, live], 'Muse | Hysteria (Live at Wembley)'],
    ['muse hysteria', [live, studio], 'Muse | Hysteria'],
    ['muse hysteria', [live], 'version-unavailable'],
    ['muse hysteria', [song('Muse', 'Hysteria', { album: 'Live at Rome' })], 'version-unavailable'],
    ['Hysteria (Live) - Muse', [studio], 'version-unavailable'],
    [
      'nle choppa shotta flow remix',
      [song('NLE Choppa', 'Shotta Flow'), song('NLE Choppa', 'Shotta Flow (Remix)')],
      'NLE Choppa | Shotta Flow (Remix)'
    ],
    ['muse hysteria 8d', [studio], 'no-match'],
    // Editions are the same recording for a listener.
    ['muse hysteria remastered', [studio], 'Muse | Hysteria'],
    // Version words that are the song's own name.
    [
      'cover me bruce springsteen',
      [song('Bruce Springsteen', 'Cover Me')],
      'Bruce Springsteen | Cover Me'
    ],
    ['oasis live forever', [song('Oasis', 'Live Forever')], 'Oasis | Live Forever'],
    ['kylie slow', [song('Kylie Minogue', 'Slow')], 'Kylie Minogue | Slow']
  ]);
});

test('multilingual queries', async () => {
  const lemon = song('Kenshi Yonezu', 'Lemon');
  await check([
    ['yoasobi アイドル', [song('YOASOBI', 'アイドル')], 'YOASOBI | アイドル'],
    [
      'iste oyle bir sey erol evgin',
      [song('Erol Evgin', 'İşte Öyle Bir Şey')],
      'Erol Evgin | İşte Öyle Bir Şey'
    ],
    ['뱅뱅뱅 bigbang', [song('BIGBANG', '뱅뱅뱅')], 'BIGBANG | 뱅뱅뱅'],
    // The artist cannot be compared across scripts: only the first exact title is trusted.
    ['米津玄師 lemon', [lemon], 'Kenshi Yonezu | Lemon'],
    ['米津玄師 lemon', [song('Other', 'Tree'), lemon], 'no-match']
  ]);
});

const ARTIST_ID = 'UCQm-Fc8TAF3c1hJffBPjxgw';
const item = (extra) => ({
  id: 'musicmusic1',
  title: 'Dudu',
  artists: [{ name: 'Tarkan', channel_id: ARTIST_ID }],
  album: { id: 'MPREb_album', name: 'Dudu' },
  duration: { seconds: 277 },
  thumbnail: {
    contents: [{ url: 'https://yt3.googleusercontent.com/x=w120-h120-l90-rj', width: 120 }]
  },
  ...extra
});
function resolver(t, search, options) {
  t.mock.method(console, 'warn', () => {});
  let calls = 0;
  let clock = 1e6;
  const instance = new YouTubeMusicResolver({
    minGapMs: 0,
    now: () => clock,
    createClient: async () => ({
      search: async (query, filter) => {
        calls++;
        assert.deepEqual(filter, { type: 'song' });
        return { songs: { contents: await search(query) } };
      },
      getInfo: async () => {
        calls++;
        throw new Error('offline');
      }
    }),
    ...options
  });
  return { instance, calls: () => calls, advance: (minutes) => (clock += minutes * 60000) };
}

test('one search returns complete metadata that later lookups reuse', async (t) => {
  const { instance, calls } = resolver(t, () => [item()]);
  const { track, reason, missing } = await instance.search('tarkan dudu');
  assert.equal(reason, null);
  assert.deepEqual(missing, []);
  assert.deepEqual(track, {
    title: 'Dudu',
    artist: 'Tarkan',
    artists: [{ id: ARTIST_ID, name: 'Tarkan' }],
    album: 'Dudu',
    albumId: 'MPREb_album',
    year: null,
    artworkUrl: 'https://yt3.googleusercontent.com/x=w544-h544-l90-rj',
    musicId: 'musicmusic1',
    duration: 277
  });
  assert.equal((await instance.resolve({ id: 'musicmusic1' })).album, 'Dudu');
  assert.equal(calls(), 1);
});

test('identical searches in flight share one request', async (t) => {
  const { instance, calls } = resolver(t, () => [item()]);
  const found = await Promise.all(
    ['tarkan dudu', 'Tarkan  Dudu', 'tarkan dudu'].map((q) => instance.search(q))
  );
  assert.ok(found.every(({ track }) => track.musicId === 'musicmusic1'));
  assert.equal(calls(), 1);
});

test('a blocked provider is left alone, longer after every refusal', async (t) => {
  const { instance, calls, advance } = resolver(t, () => {
    throw new Error('Request to https://x failed with status code 403');
  });
  assert.equal((await instance.search('a b')).reason, 'provider-blocked');
  assert.equal((await instance.search('c d')).reason, 'provider-blocked');
  assert.equal(await instance.resolve({ id: 'abcdefghijk' }), null);
  assert.equal(calls(), 1);
  advance(16);
  assert.equal((await instance.search('e f')).reason, 'provider-blocked');
  assert.equal(calls(), 2);
  advance(16);
  await instance.search('g h');
  assert.equal(calls(), 2, 'the second pause is twice as long');
});

test('temporary failures fall back, and repeated ones pause briefly', async (t) => {
  let online = false;
  const { instance, calls, advance } = resolver(t, () => {
    if (!online) throw new Error('socket hang up');
    return [item()];
  });
  assert.equal((await instance.search('1 a')).reason, 'provider-error');
  assert.equal((await instance.search('2 a')).reason, 'provider-error');
  assert.equal((await instance.search('3 a')).reason, 'provider-unavailable');
  assert.equal((await instance.search('tarkan dudu')).reason, 'provider-unavailable');
  assert.equal(calls(), 3);
  online = true;
  advance(2);
  assert.equal((await instance.search('tarkan dudu')).track.title, 'Dudu');
});

test('playback does not wait for a slow search', async (t) => {
  const { instance } = resolver(
    t,
    () => new Promise((resolve) => setTimeout(resolve, 80, [item()])),
    {
      searchTimeoutMs: 10
    }
  );
  assert.deepEqual(await instance.search('tarkan dudu'), {
    track: null,
    reason: 'timeout',
    missing: null
  });
});
