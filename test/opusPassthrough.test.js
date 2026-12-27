const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  createAudioPlayer,
  createAudioResource
} = require('@discordjs/voice');
const { openOpusStream, readOpusPackets } = require('../src/core/opusPassthrough');

const UNKNOWN_SIZE = Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
const STEREO_20MS = 0xfc;

function element(id, ...parts) {
  const body = Buffer.concat(parts);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(0x10000000 + body.length);
  return Buffer.concat([Buffer.from(id, 'hex'), size, body]);
}

function opusHead({ channels = 2, gain = 0, mapping = 0 } = {}) {
  const head = Buffer.alloc(19);
  head.write('OpusHead');
  head[8] = 1;
  head[9] = channels;
  head.writeUInt32LE(48000, 12);
  head.writeInt16LE(gain, 16);
  head[18] = mapping;
  return head;
}

const block = (packet, flags = 0x80) =>
  element('a3', Buffer.from([0x81, 0, 0, flags]), Buffer.from(packet));

function webm(blocks, { head = opusHead(), tracks = 1, streamed = false } = {}) {
  const track = element('ae', element('63a2', head));
  const body = [
    element('1654ae6b', ...Array(tracks).fill(track)),
    element('1f43b675', element('e7', Buffer.from([0])), ...blocks)
  ];
  const segment = streamed
    ? Buffer.concat([Buffer.from('18538067', 'hex'), UNKNOWN_SIZE, ...body])
    : element('18538067', ...body);
  return Buffer.concat([element('1a45dfa3', Buffer.from('header')), segment]);
}

const packets = Array.from({ length: 30 }, (_, i) => [STEREO_20MS, i, i + 1]);
const good = webm(packets.map((packet) => block(packet)));

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'opus-passthrough-'));
test.after(() => fs.rmSync(directory, { recursive: true, force: true }));
function save(name, content) {
  const file = path.join(directory, name);
  fs.writeFileSync(file, content);
  return file;
}

test('returns every packet unchanged and in order', () => {
  assert.deepEqual(
    readOpusPackets(good).map((packet) => [...packet]),
    packets
  );
});

test('reads block groups and segments of unknown size', () => {
  const group = element('a0', element('a1', Buffer.from([0x81, 0, 0, 0, STEREO_20MS, 9])));
  const file = webm([block(packets[0]), group], { streamed: true });
  assert.deepEqual(
    readOpusPackets(file).map((packet) => [...packet]),
    [packets[0], [STEREO_20MS, 9]]
  );
});

test('refuses audio that Discord would play wrongly', () => {
  const one = [block(packets[0])];
  const cases = {
    'packet-duration': [
      webm([...one, block([0xf4, 1])]), // 10 ms
      webm([block([0x18, 1])]), // 60 ms
      webm([block([0xfd, 1, 1])]), // two 20 ms frames
      webm([block([])])
    ],
    laced: [webm([block(packets[0], 0x82)])],
    'not-opus': [webm(one, { head: Buffer.from('\x02vorbis..............') })],
    channels: [
      webm(one, { head: opusHead({ channels: 6, mapping: 1 }) }),
      webm(one, { head: opusHead({ mapping: 1 }) })
    ],
    gain: [webm(one, { head: opusHead({ gain: 256 }) })],
    'several-tracks': [webm(one, { tracks: 2 })],
    'no-audio': [webm([])],
    'not-webm': [Buffer.alloc(0), Buffer.from('ID3 something else')],
    damaged: [good.subarray(0, good.length - 1)]
  };
  for (const [reason, files] of Object.entries(cases)) {
    for (const file of files) assert.throws(() => readOpusPackets(file), { message: reason });
  }
});

test('a file cut at any byte never yields a wrong packet or an unexpected error', () => {
  for (let length = 0; length < good.length; length++) {
    try {
      readOpusPackets(good.subarray(0, length));
      assert.fail(`accepted ${length} of ${good.length} bytes`);
    } catch (error) {
      assert.equal(error.unusable, true, error.stack);
    }
  }
});

test('leaves unusable, missing and very long files to FFmpeg', () => {
  assert.equal(openOpusStream(save('song.m4a', good)), null);
  assert.equal(openOpusStream(save('broken.webm', 'text')), null);
  assert.equal(openOpusStream(path.join(directory, 'missing.webm')), null);
  const long = save('long.webm', good);
  fs.truncateSync(long, 16 * 1024 * 1024 + 1);
  assert.equal(openOpusStream(long), null);
});

test('the real player sends the packets, pauses, resumes and finishes', async () => {
  const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
  const sent = [];
  const connection = {
    state: { status: 'ready' },
    prepareAudioPacket: (packet) => sent.push([...packet]),
    dispatchAudio() {},
    setSpeaking() {},
    onSubscriptionRemoved() {}
  };
  player.subscribe(connection);
  const reached = (status) => new Promise((resolve) => player.once(status, resolve));
  const resource = createAudioResource(openOpusStream(save('play.webm', good)), {
    inputType: StreamType.Opus
  });
  assert.equal(resource.edges.length, 0);

  const playing = reached(AudioPlayerStatus.Playing);
  player.play(resource);
  await playing;
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(player.pause(), true);
  const position = resource.playbackDuration;
  assert.ok(position > 0 && position < 600);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(resource.playbackDuration, position);

  const idle = reached(AudioPlayerStatus.Idle);
  player.unpause();
  await idle;
  const music = sent.filter((packet) => packet[0] === STEREO_20MS);
  assert.deepEqual(music, packets);
  assert.ok(resource.playbackDuration >= packets.length * 20);
});
