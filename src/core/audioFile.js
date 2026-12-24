const fs = require('fs');

const HEADER_BYTES = 64 * 1024;
const header = Buffer.allocUnsafe(HEADER_BYTES);

// True for an audio-only WebM holding Opus, which Discord can play without transcoding.
// Everything else, including unreadable files, is left to FFmpeg.
function isOpusWebm(filePath) {
  if (!/\.webm$/i.test(filePath)) return false;
  let descriptor;
  try {
    descriptor = fs.openSync(filePath, 'r');
    const length = fs.readSync(descriptor, header, 0, HEADER_BYTES, 0);
    const text = header.toString('latin1', 0, length);
    return text.includes('A_OPUS') && !/V_(?:VP|AV1|MPEG)|A_VORBIS/.test(text);
  } catch {
    return false;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

module.exports = { isOpusWebm };
