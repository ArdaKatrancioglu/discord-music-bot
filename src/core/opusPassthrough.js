const fs = require('fs');
const { Readable } = require('stream');

// Hands a WebM file's Opus packets to Discord as they are, without another lossy encoding. The
// voice library sends one packet every 20 ms and derives the playback position from their number,
// so the whole file is checked before it starts. Anything unusual is left to FFmpeg, which
// plays every format. Once started, nothing is read from the file and nothing can fail.

const PACKET_MS = 20;
// The file is read at once; about 8 minutes of Premium audio or 16 minutes of standard audio.
const MAX_BYTES = 16 * 1024 * 1024;

const EBML = 0x1a45dfa3;
// Elements to look into: Segment, Tracks, TrackEntry, Cluster and BlockGroup.
const CONTAINERS = new Set([0x18538067, 0x1654ae6b, 0xae, 0x1f43b675, 0xa0]);
const TRACK_ENTRY = 0xae;
const CODEC_PRIVATE = 0x63a2;
const SIMPLE_BLOCK = 0xa3;
const BLOCK = 0xa1;

function unusable(reason) {
  return Object.assign(new Error(reason), { unusable: true });
}

function readNumber(buffer, offset, keepMarker) {
  const first = buffer[offset];
  const length = first ? Math.clz32(first) - 23 : 9;
  if (length > 8 || offset + length > buffer.length) throw unusable('damaged');
  let value = keepMarker ? first : first & (0xff >> length);
  let unknown = !keepMarker && value === 0xff >> length;
  for (let i = 1; i < length; i++) {
    value = value * 256 + buffer[offset + i];
    unknown &&= buffer[offset + i] === 0xff;
  }
  return { value, unknown, end: offset + length };
}

// The first byte holds the frame duration and the number of frames (RFC 6716, section 3.1).
function packetDuration(packet) {
  const config = packet[0] >> 3;
  const frame =
    config < 12
      ? [10, 20, 40, 60][config % 4]
      : config < 16
        ? [10, 20][config % 2]
        : [2.5, 5, 10, 20][config % 4];
  const count = [1, 2, 2, packet[1] & 63][packet[0] & 3];
  return frame * count;
}

function checkHeader(header) {
  if (header.toString('latin1', 0, 8) !== 'OpusHead') throw unusable('not-opus');
  // FFmpeg would apply the gain and map surround channels; Discord does neither.
  if (header.length < 19 || header[9] > 2 || header[18] !== 0) throw unusable('channels');
  if (header.readInt16LE(16) !== 0) throw unusable('gain');
}

// Returns all packets of a WebM file with a single Opus track, or throws.
function readOpusPackets(buffer) {
  const packets = [];
  let tracks = 0;
  let offset = 0;
  if (buffer.length < 4 || buffer.readUInt32BE(0) !== EBML) throw unusable('not-webm');
  while (offset < buffer.length) {
    const id = readNumber(buffer, offset, true);
    const size = readNumber(buffer, id.end, false);
    offset = size.end;
    if (id.value === TRACK_ENTRY && ++tracks > 1) throw unusable('several-tracks');
    const isContainer = CONTAINERS.has(id.value);
    const end = offset + size.value;
    // Only containers may have an unknown size, as in recordings of live streams.
    if (size.unknown ? !isContainer : end > buffer.length) throw unusable('damaged');
    if (isContainer) continue;
    if (id.value === CODEC_PRIVATE) checkHeader(buffer.subarray(offset, end));
    else if (id.value === SIMPLE_BLOCK || id.value === BLOCK) {
      // Track number, two bytes of time, and flags, two of which mean several packets per block.
      const flags = readNumber(buffer, offset, false).end + 2;
      if (buffer[flags] & 0x06) throw unusable('laced');
      const packet = buffer.subarray(flags + 1, end);
      if (!packet.length || packetDuration(packet) !== PACKET_MS) throw unusable('packet-duration');
      packets.push(packet);
    }
    offset = end;
  }
  if (!tracks || !packets.length) throw unusable('no-audio');
  return packets;
}

// The file's packets as a stream for createAudioResource, or null when FFmpeg has to play it.
function openOpusStream(filePath) {
  try {
    if (!filePath.endsWith('.webm')) throw unusable('not-webm');
    if (fs.statSync(filePath).size > MAX_BYTES) throw unusable('too-long');
    const packets = readOpusPackets(fs.readFileSync(filePath));
    const bytes = packets.reduce((sum, packet) => sum + packet.length, 0);
    const kbps = Math.round((bytes * 8) / (packets.length * PACKET_MS));
    console.log(`[Playback] audio=passthrough bitrate=${kbps}k`);
    return Readable.from(packets);
  } catch (error) {
    const reason = error.unusable ? error.message : error.code || 'unreadable';
    console.log(`[Playback] audio=ffmpeg reason=${reason}`);
    return null;
  }
}

module.exports = { openOpusStream, readOpusPackets };
