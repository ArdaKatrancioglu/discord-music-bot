const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_NAME_BYTES,
  archiveFileName,
  contentDisposition,
  sanitizeFileName,
  trackEntryName,
  trackFileName
} = require('../src/core/downloadNames');
const { parsePublicBaseUrl } = require('../src/core/downloadConfig');

const name = (artist, title, artists) => trackFileName({ artist, title, artists });

test('tracks are named artist - title, or by title alone without an artist', () => {
  assert.equal(name('INNA', 'Heaven'), 'INNA - Heaven');
  assert.equal(name(null, 'Heaven'), 'Heaven');
  assert.equal(name('  ', 'Heaven'), 'Heaven');
  assert.equal(trackFileName({}), 'Unknown track');
  assert.equal(
    trackEntryName({ artist: 'INNA', title: 'Heaven', filePath: '/music/id_x.WEBM' }),
    'INNA - Heaven.webm'
  );
});

test('an artist the title already names is not repeated', () => {
  assert.equal(name('INNA', 'INNA - Heaven'), 'INNA - Heaven');
  assert.equal(name('inna', 'Inna – Heaven (Official Video)'), 'Inna – Heaven (Official Video)');
  assert.equal(name('Sıla', 'SILA - Kafa'), 'SILA - Kafa');
  assert.equal(name('INNA, Yandel', 'INNA feat. Yandel - In Your Eyes', [{ name: 'INNA' }]),
    'INNA feat. Yandel - In Your Eyes');
  assert.equal(name('INNA', 'Heaven - INNA'), 'Heaven - INNA');
  // The same word without being the credit.
  assert.equal(name('Love', 'Love Story - Remastered'), 'Love - Love Story - Remastered');
  assert.equal(name('INNA', 'Heaven (INNA Remix)'), 'INNA - Heaven (INNA Remix)');
});

test('names keep Unicode and lose what filesystems or terminals misread', () => {
  assert.equal(sanitizeFileName('Şarkı: Adı? *<>|'), 'Şarkı Adı');
  assert.equal(sanitizeFileName('../../etc/passwd'), 'etc passwd');
  assert.equal(sanitizeFileName('safe\u202egpj.exe\u0000'), 'safegpj.exe');
  assert.equal(sanitizeFileName('CON'), '_CON');
  assert.equal(sanitizeFileName('Conan'), 'Conan');
  for (const empty of ['', '  ', '...', '???']) assert.equal(sanitizeFileName(empty), 'track');
});

test('names stay below 255 bytes, cut between characters, and keep the title', () => {
  for (const title of ['音'.repeat(300), '👨‍👩‍👧'.repeat(60), 'a'.repeat(400)]) {
    const entry = trackEntryName({ artist: '歌手'.repeat(80), title, filePath: 'x.webm' });
    assert.ok(Buffer.byteLength(entry) <= MAX_NAME_BYTES + 5, `${Buffer.byteLength(entry)} bytes`);
    assert.ok(entry.isWellFormed());
  }
  assert.doesNotMatch(sanitizeFileName('👨‍👩‍👧'.repeat(60)), /\u200d$/);
  assert.match(name('Very Long Artist '.repeat(40), 'Heaven'), / - Heaven$/);
});

test('the archive is named after the track, or after the user and the real track count', () => {
  const track = { artist: 'INNA', title: 'Heaven' };
  assert.equal(archiveFileName({ tracks: [track], username: 'Bob' }), 'INNA - Heaven.zip');
  assert.equal(
    archiveFileName({ tracks: Array(30).fill(track), username: 'ZeWhiteRabbit' }),
    'ZeWhiteRabbit icin 30 muzik.zip'
  );
  assert.equal(archiveFileName({ tracks: [track, track], username: '///' }), 'user icin 2 muzik.zip');
});

test('the header carries the exact name and cannot be broken out of', () => {
  const header = contentDisposition('Şarkı\'s (Güzel) "x"\r\nX-Evil: 1.zip');
  assert.doesNotMatch(header, /[\r\n]/);
  assert.match(header, /^attachment; filename="[^"\\%]*"; filename\*=UTF-8''[^\s'()"]+$/);
  assert.equal(
    decodeURIComponent(header.split('UTF-8\'\'')[1]),
    'Şarkı\'s (Güzel) "x"\r\nX-Evil: 1.zip'
  );
});

test('only usable public addresses are accepted', () => {
  assert.equal(parsePublicBaseUrl('https://music.example.com/'), 'https://music.example.com');
  assert.equal(parsePublicBaseUrl('https://example.com/music/'), 'https://example.com/music');
  for (const bad of [undefined, '', 'music.example.com', 'ftp://x.y', 'https://u:p@x.y', 'https://x.y/?a=1'])
    assert.equal(parsePublicBaseUrl(bad), null, String(bad));
});
