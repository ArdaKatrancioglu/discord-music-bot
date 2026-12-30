const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { crc32, inflateRawSync } = require('zlib');

const {
  createArchive,
  estimateArchiveSize,
  uniqueEntryName
} = require('../src/services/zipArchiveService');

function tempFile(name, contents) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zip-test-')), name);
  fs.writeFileSync(file, contents);
  return file;
}

// A minimal independent ZIP reader: enough to validate structure without trusting the writer.
function readZip(buffer) {
  assert.ok(buffer.length > 22, 'archive too small');
  const eocdOffset = buffer.length - 22;
  assert.equal(buffer.readUInt32LE(eocdOffset), 0x06054b50, 'missing end of central directory');
  const entries = buffer.readUInt16LE(eocdOffset + 10);
  const centralOffset = buffer.readUInt32LE(eocdOffset + 16);
  assert.equal(entries, 1);
  assert.equal(buffer.readUInt32LE(centralOffset), 0x02014b50, 'missing central directory');
  const nameLength = buffer.readUInt16LE(centralOffset + 28);
  const name = buffer.toString('utf8', centralOffset + 46, centralOffset + 46 + nameLength);
  const method = buffer.readUInt16LE(centralOffset + 10);
  const flags = buffer.readUInt16LE(centralOffset + 8);
  const crc = buffer.readUInt32LE(centralOffset + 16);
  const size = buffer.readUInt32LE(centralOffset + 24);
  const localOffset = buffer.readUInt32LE(centralOffset + 42);
  assert.equal(buffer.readUInt32LE(localOffset), 0x04034b50, 'missing local header');
  const localNameLength = buffer.readUInt16LE(localOffset + 26);
  const localName = buffer.toString('utf8', localOffset + 30, localOffset + 30 + localNameLength);
  const localMethod = buffer.readUInt16LE(localOffset + 8);
  const localCrc = buffer.readUInt32LE(localOffset + 14);
  const localCompressed = buffer.readUInt32LE(localOffset + 18);
  const localSize = buffer.readUInt32LE(localOffset + 22);
  assert.equal(buffer.readUInt32LE(centralOffset + 20), localCompressed);
  const dataOffset = localOffset + 30 + localNameLength + buffer.readUInt16LE(localOffset + 28);
  const data = inflateRawSync(buffer.subarray(dataOffset, dataOffset + localCompressed));
  return { name, method, flags, crc, size, localName, localMethod, localCrc, localSize, data };
}

test('archives compress files and keep Unicode names intact', async () => {
  const contents = Buffer.concat([
    Buffer.from('Şarkı adı — özel karakterler: çğöüış 中文 🎵\n'),
    Buffer.alloc(200000, 3)
  ]);
  const source = tempFile('song.opus', contents);
  const outPath = path.join(os.tmpdir(), `zip-unicode-${Date.now()}.zip`);
  const result = await createArchive({
    outPath,
    entries: [{ name: 'Şarkı Adı (Official Audio).opus', filePath: source }]
  });

  const buffer = fs.readFileSync(outPath);
  const entry = readZip(buffer);
  assert.equal(entry.name, 'Şarkı Adı (Official Audio).opus');
  assert.equal(entry.localName, entry.name);
  assert.equal(entry.method, 8, 'DEFLATE');
  assert.equal(entry.localMethod, 8, 'DEFLATE in local header');
  assert.ok(buffer.length < contents.length / 10, 'repetitive data shrinks');
  assert.ok(entry.flags & 0x0800, 'UTF-8 filename flag set');
  assert.equal(entry.crc, crc32(contents) >>> 0);
  assert.equal(entry.size, contents.length);
  assert.equal(entry.localSize, contents.length);
  assert.equal(entry.localCrc, crc32(contents) >>> 0);
  assert.deepEqual(entry.data, contents, 'the unpacked bytes match the source exactly');
  assert.equal(result.entryCount, 1);
  assert.equal(result.archiveSize, buffer.length);
  assert.ok(
    estimateArchiveSize([{ name: entry.name, size: contents.length }]) >= buffer.length,
    'the reserved size is never too small'
  );
  fs.rmSync(path.dirname(source), { recursive: true, force: true });
  fs.rmSync(outPath, { force: true });
});

test('the estimate also covers data that cannot be compressed, of any size', async () => {
  for (const size of [0, 1, 5000, 3_000_000]) {
    const source = tempFile('noise.mp3', randomBytes(size));
    const outPath = `${source}.zip`;
    const { archiveSize } = await createArchive({
      outPath,
      entries: [{ name: 'n.mp3', filePath: source }]
    });
    assert.deepEqual(readZip(fs.readFileSync(outPath)).data, fs.readFileSync(source));
    assert.ok(estimateArchiveSize([{ name: 'n.mp3', size }]) >= archiveSize, `${size} bytes`);
    fs.rmSync(path.dirname(source), { recursive: true, force: true });
  }
});

test('the archive interface accepts multiple tracks for future batch downloads', async () => {
  const first = tempFile('one.opus', Buffer.from('first'));
  const second = tempFile('two.opus', Buffer.from('second'));
  const outPath = path.join(os.tmpdir(), `zip-multi-${Date.now()}.zip`);
  const result = await createArchive({
    outPath,
    entries: [
      { name: 'One.opus', filePath: first },
      { name: 'Two.opus', filePath: second }
    ]
  });
  const buffer = fs.readFileSync(outPath);
  // Both central directory records are present.
  assert.equal(buffer.readUInt16LE(buffer.length - 22 + 10), 2);
  assert.equal(result.entryCount, 2);
  fs.rmSync(path.dirname(first), { recursive: true, force: true });
  fs.rmSync(path.dirname(second), { recursive: true, force: true });
  fs.rmSync(outPath, { force: true });
});

test('duplicate entry names inside one archive are de-duplicated', async () => {
  const source = tempFile('same.opus', Buffer.from('same'));
  const used = new Set();
  assert.equal(uniqueEntryName('Song.opus', used), 'Song.opus');
  assert.equal(uniqueEntryName('Song.opus', used), 'Song (2).opus');
  assert.equal(uniqueEntryName('SONG.opus', used), 'SONG (3).opus', 'also when only case differs');
  fs.rmSync(path.dirname(source), { recursive: true, force: true });
});
