const fs = require('fs');
const { atomicWrite } = require('./atomicFile');
const { NOOP_TRACE, describeError } = require('../services/perfService');

const DAY = 86400000;
const SEARCH_TIMEOUT_MS = 3000;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const asText = (value) => (typeof value === 'string' ? value : value?.toString?.() || '');
const videoId = (item) => item?.video_id || item?.id || item?.endpoint?.payload?.videoId;

function cleanMusicTitle(value, artists = []) {
  const noise =
    '(?:official\\s+(?:music\\s+)?(?:video|audio|visualizer)|music\\s+video|lyric(?:s|\\s+video)?|visualizer|hd|hq|4k(?:\\s+hd)?)';
  let title = asText(value)
    .replace(new RegExp(`\\s*[([]\\s*${noise}\\s*[)\\]]`, 'gi'), ' ')
    .replace(new RegExp(`\\s*[|｜]\\s*${noise}\\s*$`, 'i'), '')
    .replace(/\s+/g, ' ')
    .trim();
  const parts = title.split(/\s+[-–—]\s+/);
  if (
    parts.length > 1 &&
    artists.some((artist) => comparable(artist.name) === comparable(parts[0]))
  ) {
    title = parts.slice(1).join(' - ').trim();
  }
  return title;
}

function mapMusicItem(item) {
  if (!item) return null;
  // author/shortByline is often the uploader. Only accept structured music artists.
  const artists = (item.artists || [])
    .map((artist) => ({
      id: artist.channel_id || artist.id || null,
      name: asText(artist.name).trim()
    }))
    .filter((artist) => artist.name);
  const musicType =
    item.endpoint?.payload?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig
      ?.musicVideoType;
  if (
    !artists.length ||
    (!item.album?.name && !['MUSIC_VIDEO_TYPE_ATV', 'MUSIC_VIDEO_TYPE_OMV'].includes(musicType))
  )
    return null;
  const title = cleanMusicTitle(item.title, artists);
  if (!title || !videoId(item)) return null;
  const year = String(item.album?.year || item.year || '').match(/^\d{4}$/);
  const thumbnails = Array.isArray(item.thumbnail)
    ? item.thumbnail
    : item.thumbnails || item.thumbnail?.contents || [];
  return {
    title,
    artist: artists.map((artist) => artist.name).join(', '),
    artists,
    album: asText(item.album?.name).trim() || null,
    year: year ? Number(year[0]) : null,
    artworkUrl: [...thumbnails].sort((a, b) => (b.width || 0) - (a.width || 0))[0]?.url || null,
    musicId: videoId(item)
  };
}

function comparable(value) {
  return asText(value)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function validatedSearchMatch(items, identity, duration) {
  if (!identity?.artist || !Number(duration)) return null;
  return (
    Array.from(items || []).find((item) => {
      const mapped = mapMusicItem(item);
      if (!mapped || !mapped.album || comparable(mapped.title) !== comparable(identity.title))
        return false;
      const artists = mapped.artists.map((artist) => comparable(artist.name)).sort();
      const expected = identity.artists.map((artist) => comparable(artist.name)).sort();
      return (
        JSON.stringify(artists) === JSON.stringify(expected) &&
        Number.isFinite(item.duration?.seconds) &&
        Math.abs(item.duration.seconds - duration) <= 8
      );
    }) || null
  );
}

function matchWatchTrack(requestedId, contents) {
  // A recommendation's own primary/counterpart relationship does not link it to our ID.
  for (const row of contents || []) {
    const primary = row.primary || row;
    const counterparts = Array.from(row.counterpart || []);
    const group = [primary, ...counterparts].filter(Boolean);
    if (!group.some((item) => videoId(item) === requestedId)) continue;
    const candidates = [...counterparts, primary].filter(Boolean);
    const selected =
      candidates.find((item) => mapMusicItem(item) && item.album?.name) ||
      candidates.find((item) => mapMusicItem(item));
    if (selected) return { item: selected, metadata: mapMusicItem(selected) };
  }
  return null;
}

async function createMusicClient() {
  const { Innertube } = await import('youtubei.js');
  const youtube = await Innertube.create({
    retrieve_player: false,
    generate_session_locally: true,
    fetch: (input, init = {}) =>
      fetch(input, {
        ...init,
        signal: init.signal
          ? AbortSignal.any([init.signal, AbortSignal.timeout(8000)])
          : AbortSignal.timeout(8000)
      })
  });
  return youtube.music;
}

class YouTubeMusicResolver {
  constructor({ createClient = createMusicClient, cachePath, minGapMs = 350, retries = 1 } = {}) {
    this.createClient = createClient;
    this.cachePath = cachePath;
    this.minGapMs = minGapMs;
    this.retries = retries;
    this.cache = {};
    this.queue = Promise.resolve();
    this.lastRequest = 0;
    if (cachePath && fs.existsSync(cachePath)) {
      try {
        this.cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      } catch {
        /* refresh corrupt cache */
      }
    }
  }

  request(operation, { trace = NOOP_TRACE, ...details } = {}) {
    const endWait = trace.start('music_queue_wait', details);
    const run = async () => {
      const gap = this.lastRequest + this.minGapMs - Date.now();
      if (gap > 0) await new Promise((resolve) => setTimeout(resolve, gap));
      this.lastRequest = Math.max(this.lastRequest, Date.now());
      endWait({ rate_limit_gap_ms: Math.max(0, gap) });
      return trace.measure('music_api', operation, null, details);
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  // A user is waiting for this one: keep the rate limit, but do not queue behind enrichment.
  async requestNow(operation, { trace = NOOP_TRACE, ...details } = {}) {
    const endWait = trace.start('music_queue_wait', details);
    const gap = Math.max(0, this.lastRequest + this.minGapMs - Date.now());
    this.lastRequest = Date.now() + gap;
    if (gap) await new Promise((resolve) => setTimeout(resolve, gap));
    endWait({ rate_limit_gap_ms: gap });
    return trace.measure('music_api', operation, null, details);
  }

  async getClient(trace = NOOP_TRACE) {
    if (!this.client) this.client = trace.measure('music_client_init', () => this.createClient());
    const pending = this.client;
    try {
      return await pending;
    } catch (error) {
      if (this.client === pending) this.client = null;
      throw error;
    }
  }

  // Songs in catalog order, with everything playback, matching and lyrics need.
  async search(query, { trace = NOOP_TRACE, timeoutMs = SEARCH_TIMEOUT_MS } = {}) {
    const search = async () => {
      const client = await this.getClient(trace);
      return this.requestNow(() => client.search(query, { type: 'song' }), { trace, op: 'search' });
    };
    let timer;
    const timeout = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error('YouTube Music search timed out');
        error.name = 'TimeoutError';
        reject(error);
      }, timeoutMs);
    });
    try {
      const results = await Promise.race([search(), timeout]);
      return Array.from(results?.songs?.contents || [])
        .map((item) => ({
          metadata: mapMusicItem(item),
          albumId: item.album?.id || null,
          duration: Number(item.duration?.seconds) || null
        }))
        .filter(
          (song) => song.metadata && song.duration && VIDEO_ID.test(song.metadata.musicId)
        );
    } finally {
      clearTimeout(timer);
    }
  }

  // Adds the release year and full-size artwork to a song found by search().
  async completeSong({ metadata: found, albumId }, { trace = NOOP_TRACE } = {}) {
    const endEnrichment = trace.start('music_enrichment');
    const cached = this.cache[found.musicId];
    if (cached?.metadata && Date.now() - cached.at < 30 * DAY) {
      endEnrichment({ cache: 'hit', matched: true });
      return cached.metadata;
    }
    const metadata = { ...found };
    try {
      if (albumId) {
        const client = await this.getClient(trace);
        await this.addAlbumDetails(client, metadata, albumId, { trace, attempt: 1 });
      }
      this.remember(found.musicId, metadata, trace);
      endEnrichment({ cache: 'miss', matched: true });
    } catch (error) {
      // The song itself is verified; it only stays without the optional details.
      endEnrichment({ cache: 'miss', matched: true, ...describeError(error) });
    }
    return metadata;
  }

  async addAlbumDetails(client, metadata, albumId, details) {
    const album = await this.request(() => client.getAlbum(albumId), {
      ...details,
      op: 'get-album'
    });
    const yearText = asText(album.header?.year || album.header?.subtitle);
    const year = yearText.match(/\b(?:19|20)\d{2}\b/);
    if (!metadata.year && year) metadata.year = Number(year[0]);
    const images = album.header?.thumbnails || album.header?.thumbnail?.contents || [];
    metadata.artworkUrl =
      [...images].sort((a, b) => (b.width || 0) - (a.width || 0))[0]?.url || metadata.artworkUrl;
  }

  remember(id, metadata, trace) {
    this.cache[id] = { at: Date.now(), metadata };
    if (this.cachePath)
      trace.measure('music_cache_write', () =>
        atomicWrite(this.cachePath, JSON.stringify(this.cache, null, 2))
      );
  }

  async resolve(track, { refresh = false, trace = NOOP_TRACE } = {}) {
    if (!VIDEO_ID.test(track.id || '')) {
      trace.skip('music_enrichment', 'invalid-video-id');
      return null;
    }
    const endEnrichment = trace.start('music_enrichment');
    const cached = this.cache[track.id];
    if (!refresh && cached && Date.now() - cached.at < (cached.metadata ? 30 * DAY : DAY)) {
      endEnrichment({ cache: 'hit', matched: Boolean(cached.metadata) });
      return cached.metadata
        ? {
          ...cached.metadata,
          title: cleanMusicTitle(cached.metadata.title, cached.metadata.artists)
        }
        : null;
    }
    let lastError;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      const details = { trace, attempt: attempt + 1 };
      const endAttempt = trace.start('music_attempt', { attempt: attempt + 1 });
      try {
        const client = await this.getClient(trace);
        const info = await this.request(() => client.getInfo(track.id), {
          ...details,
          op: 'get-info'
        });
        const panel = await this.request(() => info.getUpNext(false), {
          ...details,
          op: 'get-up-next'
        });
        const match = matchWatchTrack(track.id, panel?.contents);
        let metadata = match?.metadata || null;
        let musicItem = match?.item;
        if (metadata && !metadata.album && client.search) {
          try {
            const results = await this.request(
              () => client.search(`${metadata.title} ${metadata.artist}`, { type: 'song' }),
              { ...details, op: 'search' }
            );
            const candidate = validatedSearchMatch(
              results.songs?.contents,
              metadata,
              track.duration || info.basic_info?.duration
            );
            if (candidate) {
              musicItem = candidate;
              metadata = mapMusicItem(candidate);
            }
          } catch {
            /* Keep direct verified metadata if optional search fails. */
          }
        }
        if (metadata && musicItem.album?.id) {
          try {
            await this.addAlbumDetails(client, metadata, musicItem.album.id, details);
          } catch {
            /* Album information is optional; the verified track remains useful. */
          }
        }
        this.remember(track.id, metadata, trace);
        endAttempt();
        endEnrichment({ cache: 'miss', matched: Boolean(metadata) });
        return metadata;
      } catch (error) {
        lastError = error;
        endAttempt(describeError(error));
        this.client = null;
      }
    }
    // Transport failures are not negative matches and must be retryable on the next run.
    console.warn(`[YouTube Music] ${track.id}: ${lastError?.message || 'lookup failed'}`);
    endEnrichment({ cache: 'miss', status: 'failed' });
    return null;
  }
}

function applyMusicMetadata(track, metadata, { overwrite = false } = {}) {
  if (!metadata) return track;
  const corrected = track.artist && track.videoTitle;
  if (corrected && !overwrite) return track;
  return { ...track, ...metadata, metadataSource: 'youtube-music' };
}

module.exports = {
  YouTubeMusicResolver,
  applyMusicMetadata,
  mapMusicItem,
  matchWatchTrack,
  validatedSearchMatch,
  cleanMusicTitle
};
