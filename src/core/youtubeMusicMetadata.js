const { NOOP_TRACE, describeError } = require('../services/perfService');

const { missingMetadata, selectSong } = require('./musicSearch');

const DAY = 86400000;
const MINUTE = 60000;
// Playback waits for a search, so a slow answer counts as none.
const SEARCH_TIMEOUT_MS = 4000;
const BLOCK_COOLDOWN_MS = 15 * MINUTE;
const MAX_COOLDOWN_MS = 4 * 60 * MINUTE;
const FAILURES_BEFORE_COOLDOWN = 3;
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
    ...(/^MPRE/.test(item.album?.id || '') ? { albumId: item.album.id } : {}),
    year: year ? Number(year[0]) : null,
    artworkUrl: [...thumbnails].sort((a, b) => (b.width || 0) - (a.width || 0))[0]?.url || null,
    musicId: videoId(item)
  };
}

// Search results only list small covers; the image host serves the size named in the URL.
function largerArtwork(url) {
  return /^https:\/\/[\w.-]+\.googleusercontent\.com\//.test(url || '')
    ? url.replace(/=w\d+-h\d+(?=-|$)/, '=w544-h544')
    : url;
}

function mapSearchItem(item) {
  const metadata = mapMusicItem(item);
  if (!metadata || !/^[A-Za-z0-9_-]{11}$/.test(metadata.musicId)) return null;
  const duration = Number(item.duration?.seconds) || null;
  return { ...metadata, artworkUrl: largerArtwork(metadata.artworkUrl), duration };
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
  constructor({
    createClient = createMusicClient,
    cache = new Map(),
    minGapMs = 350,
    retries = 1,
    searchTimeoutMs = SEARCH_TIMEOUT_MS,
    now = Date.now
  } = {}) {
    this.createClient = createClient;
    // Anything with Map-like get/set, such as MusicMetadataRepository.
    this.cache = cache;
    this.minGapMs = minGapMs;
    this.retries = retries;
    this.searchTimeoutMs = searchTimeoutMs;
    this.now = now;
    this.searches = new Map();
    this.failures = 0;
    this.blocks = 0;
    this.pausedUntil = 0;
    this.pauseReason = null;
    this.queue = Promise.resolve();
    this.lastRequest = 0;
  }

  // Why no request may be sent now, or null.
  unavailable() {
    return this.now() < this.pausedUntil ? this.pauseReason : null;
  }

  noteFailure(error) {
    this.client = null;
    const refused = /status code (?:403|429)\b/.test(error?.message);
    // An answer about one video, such as "unavailable", says nothing about the service.
    const answered =
      error?.constructor?.name === 'InnertubeError' && !/status code/.test(error.message);
    if (answered) return;
    this.failures++;
    if (!refused && this.failures < FAILURES_BEFORE_COOLDOWN) return;
    // A refusal lasts longer with every further request, so each one doubles the pause.
    const pause = refused
      ? Math.min(MAX_COOLDOWN_MS, BLOCK_COOLDOWN_MS * 2 ** this.blocks++)
      : MINUTE;
    this.pausedUntil = this.now() + pause;
    this.pauseReason = refused ? 'provider-blocked' : 'provider-unavailable';
    console.warn(
      `[YouTube Music] Pausing requests for ${pause / MINUTE} min (${this.pauseReason}); regular YouTube is used meanwhile.`
    );
  }

  noteSuccess() {
    this.failures = 0;
    this.blocks = 0;
  }

  request(operation, { trace = NOOP_TRACE, ...details } = {}) {
    const endWait = trace.start('music_queue_wait', details);
    const run = async () => {
      const gap = this.lastRequest + this.minGapMs - Date.now();
      if (gap > 0) await new Promise((resolve) => setTimeout(resolve, gap));
      this.lastRequest = Date.now();
      endWait({ rate_limit_gap_ms: Math.max(0, gap) });
      trace.countRequest();
      return trace.measure('music_api', operation, null, details);
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  // Finds the song a text query names: { track, reason, missing }. track is null when regular
  // YouTube should be searched instead, with the reason. Never throws.
  async search(query, { trace = NOOP_TRACE } = {}) {
    const paused = this.unavailable();
    if (paused) {
      trace.skip('music_search', paused);
      return { track: null, reason: paused };
    }
    const end = trace.start('music_search');
    const key = comparable(query);
    let pending = this.searches.get(key);
    const shared = Boolean(pending);
    if (!pending) {
      pending = this.runSearch(query, trace).finally(() => this.searches.delete(key));
      this.searches.set(key, pending);
    }
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, this.searchTimeoutMs, { track: null, reason: 'timeout' });
    });
    const result = await Promise.race([pending, timeout]);
    clearTimeout(timer);
    const missing = result.track ? missingMetadata(result.track) : null;
    end({
      shared,
      matched: Boolean(result.track),
      fallback: result.reason,
      rank: result.rank,
      results: result.results,
      missing: missing?.join('+') || undefined
    });
    return { track: result.track, reason: result.reason, missing };
  }

  async runSearch(query, trace) {
    try {
      this.client ||= trace.measure('music_client_init', () => this.createClient());
      const client = await this.client;
      const response = await this.request(() => client.search(query, { type: 'song' }), {
        trace,
        op: 'search'
      });
      this.noteSuccess();
      const songs = Array.from(response.songs?.contents || [], mapSearchItem).filter(Boolean);
      const selection = await selectSong(query, songs);
      if (selection.track) this.remember(selection.track);
      return { ...selection, results: songs.length };
    } catch (error) {
      this.noteFailure(error);
      console.warn(`[YouTube Music] Search failed: ${error?.message || error}`);
      return { track: null, reason: this.unavailable() || 'provider-error' };
    }
  }

  // Later lookups of this track, for example by its URL, need no request.
  remember({ duration: _duration, ...metadata }) {
    try {
      if (!this.cache.get(metadata.musicId)?.metadata)
        this.cache.set(metadata.musicId, { at: Date.now(), metadata });
    } catch (error) {
      console.warn('[YouTube Music] Could not cache search result:', error.message);
    }
  }

  async resolve(track, { refresh = false, trace = NOOP_TRACE } = {}) {
    if (!/^[A-Za-z0-9_-]{11}$/.test(track.id || '')) {
      trace.skip('music_enrichment', 'invalid-video-id');
      return null;
    }
    const endEnrichment = trace.start('music_enrichment');
    const cached = this.cache.get(track.id);
    if (!refresh && cached && Date.now() - cached.at < (cached.metadata ? 30 * DAY : DAY)) {
      endEnrichment({ cache: 'hit', matched: Boolean(cached.metadata) });
      return cached.metadata
        ? {
          ...cached.metadata,
          title: cleanMusicTitle(cached.metadata.title, cached.metadata.artists)
        }
        : null;
    }
    const paused = this.unavailable();
    if (paused) {
      endEnrichment({ status: 'skipped', reason: paused });
      return null;
    }
    let lastError;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      const details = { trace, attempt: attempt + 1 };
      const endAttempt = trace.start('music_attempt', { attempt: attempt + 1 });
      try {
        if (!this.client)
          this.client = trace.measure('music_client_init', () => this.createClient());
        const client = await this.client;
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
            const album = await this.request(() => client.getAlbum(musicItem.album.id), {
              ...details,
              op: 'get-album'
            });
            const yearText = asText(album.header?.year || album.header?.subtitle);
            const year = yearText.match(/\b(?:19|20)\d{2}\b/);
            if (!metadata.year && year) metadata.year = Number(year[0]);
            const images = album.header?.thumbnails || album.header?.thumbnail?.contents || [];
            metadata.artworkUrl =
              [...images].sort((a, b) => (b.width || 0) - (a.width || 0))[0]?.url ||
              metadata.artworkUrl;
          } catch {
            /* Album information is optional; the verified track remains useful. */
          }
        }
        try {
          trace.measure('music_cache_write', () =>
            this.cache.set(track.id, { at: Date.now(), metadata })
          );
        } catch (error) {
          // The lookup itself succeeded; failing to cache it must not trigger a retry.
          console.warn('[YouTube Music] Could not cache lookup:', error.message);
        }
        this.noteSuccess();
        endAttempt();
        endEnrichment({ cache: 'miss', matched: Boolean(metadata) });
        return metadata;
      } catch (error) {
        lastError = error;
        endAttempt(describeError(error));
        this.noteFailure(error);
        if (this.unavailable()) break;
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
