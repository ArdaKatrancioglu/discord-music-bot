// Streaming ZIP archive generation for the music download feature.
//
// Audio is already compressed, so archives use ZIP STORE mode (method 0) without a compression
// pass. The container is written through a file handle while the audio streams in chunks, from
// disk or from a converter, so memory stays flat regardless of archive size
// and the event loop is never blocked by the work.
//
// Node 22 provides zlib.crc32, so no third-party archive dependency is needed.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { crc32 } = require('zlib');

const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const CENTRAL_FILE_HEADER_SIGNATURE = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;
// Bit 11 marks filenames as UTF-8, which every current ZIP reader understands.
const UTF8_FLAG = 0x0800;
const STORED = 0;
// -rw-r--r-- in the upper half, where Unix tools look for it.
const UNIX_REGULAR_FILE = (0o100644 << 16) >>> 0;
const LOCAL_HEADER_BYTES = 30;
const CENTRAL_HEADER_BYTES = 46;
const END_OF_CENTRAL_DIRECTORY_BYTES = 22;
// 1980-01-01, the first instant the DOS timestamp format can represent.
const DOS_EPOCH = Date.UTC(1980, 0, 1);

function dosDateTime(date) {
  const clamped = Math.max(date.getTime(), DOS_EPOCH);
  const d = new Date(clamped);
  const year = Math.min(d.getUTCFullYear(), 2107);
  const dosTime =
    (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2);
  const dosDate = ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
  return { dosTime, dosDate };
}

// Keeps duplicate entry names distinct inside one archive: "Song.mp3", "Song (2).mp3", ...
// Names that only differ in case would overwrite each other on Windows and macOS.
function uniqueEntryName(name, used) {
  const key = (value) => value.normalize('NFC').toLowerCase();
  if (!used.has(key(name))) {
    used.add(key(name));
    return name;
  }
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length) || name;
  for (let suffix = 2; ; suffix++) {
    const candidate = `${base} (${suffix})${ext}`;
    if (!used.has(key(candidate))) {
      used.add(key(candidate));
      return candidate;
    }
  }
}

class ZipWriter {
  constructor(handle) {
    this.handle = handle;
    this.offset = 0;
    this.centralDirectory = [];
  }

  // A single write may store less than it was given, for example when the disk fills up.
  async writeAt(buffer, position) {
    for (let done = 0; done < buffer.length; ) {
      const { bytesWritten } = await this.handle.write(
        buffer,
        done,
        buffer.length - done,
        position + done
      );
      if (!bytesWritten) throw new Error('The archive could not be written completely.');
      done += bytesWritten;
    }
  }

  async write(buffer) {
    await this.writeAt(buffer, this.offset);
    this.offset += buffer.length;
  }

  // Streams one stored file into the archive, or what `read` makes of it. The local header is written with placeholder CRC
  // and size fields, then patched in place with a positional write once the data has passed
  // through — one read pass, and no data descriptors, so every ZIP reader accepts the result.
  async addEntry(entryName, sourcePath, { signal, read, maxBytes = Infinity } = {}) {
    const stats = await fsp.stat(sourcePath);
    const { dosTime, dosDate } = dosDateTime(
      stats.mtime instanceof Date && !Number.isNaN(stats.mtime) ? stats.mtime : new Date()
    );
    const nameBytes = Buffer.from(entryName, 'utf8');
    const localHeaderOffset = this.offset;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(LOCAL_FILE_HEADER_SIGNATURE, 0);
    header.writeUInt16LE(20, 4); // version needed to extract
    header.writeUInt16LE(UTF8_FLAG, 6);
    header.writeUInt16LE(STORED, 8);
    header.writeUInt16LE(dosTime, 10);
    header.writeUInt16LE(dosDate, 12);
    header.writeUInt32LE(0, 14); // CRC-32 placeholder
    header.writeUInt32LE(0, 18); // compressed size placeholder
    header.writeUInt32LE(0, 22); // uncompressed size placeholder
    header.writeUInt16LE(nameBytes.length, 26);
    header.writeUInt16LE(0, 28); // extra field length
    await this.write(header);
    await this.write(nameBytes);

    let checksum = 0;
    let written = 0;
    const chunks = read
      ? read({ signal })
      : fs.createReadStream(sourcePath, { highWaterMark: 256 * 1024, signal });
    for await (const chunk of chunks) {
      if (this.offset + chunk.length > maxBytes)
        throw new Error('The archive is larger than expected.');
      checksum = crc32(chunk, checksum >>> 0);
      written += chunk.length;
      await this.write(chunk);
    }

    // Patch CRC-32, compressed size and uncompressed size (local header offsets 14/18/22).
    const patched = Buffer.alloc(12);
    patched.writeUInt32LE(checksum >>> 0, 0);
    patched.writeUInt32LE(written, 4);
    patched.writeUInt32LE(written, 8);
    await this.writeAt(patched, localHeaderOffset + 14);

    this.centralDirectory.push({
      nameBytes,
      dosTime,
      dosDate,
      checksum: checksum >>> 0,
      size: written,
      localHeaderOffset
    });
    return written;
  }

  async finish() {
    const directoryStart = this.offset;
    for (const entry of this.centralDirectory) {
      const record = Buffer.alloc(46);
      record.writeUInt32LE(CENTRAL_FILE_HEADER_SIGNATURE, 0);
      record.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, version 2.0
      record.writeUInt16LE(20, 6); // version needed to extract
      record.writeUInt16LE(UTF8_FLAG, 8);
      record.writeUInt16LE(STORED, 10);
      record.writeUInt16LE(entry.dosTime, 12);
      record.writeUInt16LE(entry.dosDate, 14);
      record.writeUInt32LE(entry.checksum, 16);
      record.writeUInt32LE(entry.size, 20);
      record.writeUInt32LE(entry.size, 24);
      record.writeUInt16LE(entry.nameBytes.length, 28);
      record.writeUInt16LE(0, 30); // extra field length
      record.writeUInt16LE(0, 32); // comment length
      record.writeUInt16LE(0, 34); // disk number start
      record.writeUInt16LE(0, 36); // internal attributes
      record.writeUInt32LE(UNIX_REGULAR_FILE, 38); // without a mode, unzip creates unreadable files
      record.writeUInt32LE(entry.localHeaderOffset, 42);
      await this.write(record);
      await this.write(entry.nameBytes);
    }
    const directorySize = this.offset - directoryStart;
    const end = Buffer.alloc(22);
    end.writeUInt32LE(END_OF_CENTRAL_DIRECTORY_SIGNATURE, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(this.centralDirectory.length, 8);
    end.writeUInt16LE(this.centralDirectory.length, 10);
    end.writeUInt32LE(directorySize, 12);
    end.writeUInt32LE(directoryStart, 16);
    end.writeUInt16LE(0, 20);
    await this.write(end);
    return this.offset;
  }
}

// Upper bound of an archive's final size; entries are { name, size }. A name counted here can still
// grow by the " (2)" of a duplicate.
function estimateArchiveSize(entries) {
  return entries.reduce(
    (total, { name, size }) =>
      total +
      size +
      LOCAL_HEADER_BYTES +
      CENTRAL_HEADER_BYTES +
      2 * (Buffer.byteLength(name) + 8),
    END_OF_CENTRAL_DIRECTORY_BYTES
  );
}

// Builds one ZIP archive. Entries are { name, filePath, read? } and keep their order; `read`
// returns the chunks to store when they are not the file itself. Fails beyond `maxBytes`.
async function createArchive({ outPath, entries, signal, maxBytes }) {
  const handle = await fsp.open(outPath, 'w');
  const writer = new ZipWriter(handle);
  try {
    const used = new Set();
    for (const entry of entries) {
      await writer.addEntry(uniqueEntryName(entry.name, used), entry.filePath, {
        signal,
        read: entry.read,
        maxBytes
      });
    }
    const size = await writer.finish();
    await handle.sync().catch(() => {});
    return { archiveSize: size, entryCount: writer.centralDirectory.length };
  } finally {
    await handle.close();
  }
}

module.exports = { ZipWriter, createArchive, estimateArchiveSize, uniqueEntryName };
