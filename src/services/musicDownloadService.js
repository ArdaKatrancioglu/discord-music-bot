// The music download workflow: resolve a track, acquire it when it is not in the library,
// build a ZIP archive, register it for secure HTTP delivery, and report progress in Discord.
//
// This service never touches playback: no voice connection, no queue, no player. It reuses the
// existing library search, metadata extraction, acquisition pipeline and library persistence.
const fsp = require('fs').promises;
const path = require('path');
const { randomBytes } = require('crypto');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } = require('discord.js');
const { config, downloadDirectory } = require('../core/downloadConfig');
const {
  getTrackFromCache,
  getTrackKey,
  addTrackToCache,
  listAllCachedTracksUnique
} = require('../core/musicIndex');
const { searchCachedMusic, indexCachedTrack } = require('./cacheSearchService');
const { scheduleEmbedding } = require('./embeddingService');
const { downloadTrack } = require('./downloadService');
const {
  classifyMetadataError,
  classifyYouTubeUrl,
  extractYouTubeVideoId,
  fetchMetadataWithFallback
} = require('../core/youtubeMetadata');
const { normalizeTrack } = require('../core/trackModel');
const { applyMusicMetadata, YouTubeMusicResolver } = require('../core/youtubeMusicMetadata');
const { MusicMetadataRepository } = require('../database/musicMetadataRepository');
const { getDatabase } = require('../database/store');
const { DownloadRepository } = require('../database/downloadRepository');
const { getTrackTitle, sanitizeTitle } = require('../utils/titleUtils');
const { createArchive, sanitizeArchiveName } = require('./zipArchiveService');
const { getStorageUsage, PARTS_DIRECTORY } = require('./downloadHttpService');
const {
  recordDownloadFeatureCommand,
  recordDownloadFeaturePreparation
} = require('./analyticsService');
const { createTrace } = require('./perfService');

const PROCESSING_COLOR = 0x5865f2;
const FAILURE_COLOR = 0xed4245;

// Links are often pasted without https://, exactly as the play pipeline accepts them.
function queryIsUrl(query) {
  return /^(https?:\/\/|www\.|((music|m)\.)?youtube\.com\/|youtu\.be\/)/i.test(query);
}

// A failure with a stable analytics classification and a short, user-safe Discord message.
class DownloadError extends Error {
  constructor(reason, userMessage) {
    super(userMessage);
    this.reason = reason;
    this.userMessage = userMessage;
  }
}

function metadataFailure(error) {
  const classification = classifyMetadataError(error);
  if (classification === 'no-results') {
    return new DownloadError(
      'track-not-found',
      'Couldn’t find that track. Try a different name or link.'
    );
  }
  if (classification === 'restricted' || classification === 'access-denied') {
    return new DownloadError('source-unavailable', 'That source is not available for downloads.');
  }
  return new DownloadError('temporary-failure', 'Something went wrong. Please try again later.');
}

function acquisitionFailure(error) {
  const classification = error?.classification;
  if (classification === 'restricted' || classification === 'access-denied') {
    return new DownloadError('source-unavailable', 'That source is not available for downloads.');
  }
  if (classification === 'format-unavailable') {
    return new DownloadError('audio-unavailable', 'The audio for this track isn’t available.');
  }
  return new DownloadError('temporary-failure', 'Something went wrong. Please try again later.');
}

async function fileIsReadable(filePath) {
  if (!filePath) return false;
  const stats = await fsp.lstat(filePath).catch(() => null);
  return Boolean(stats?.isFile() && stats.size > 0);
}

let musicResolver = null;
function getMusicResolver() {
  musicResolver ||= new YouTubeMusicResolver({ cache: new MusicMetadataRepository(getDatabase()) });
  return musicResolver;
}

// Bounded archive generation: at most `limit` ZIPs are built at once, the rest wait.
function createSemaphore(limit) {
  let active = 0;
  const waiting = [];
  return async function run(task) {
    if (active >= limit) {
      await new Promise((resolve) => waiting.push(resolve));
    }
    active++;
    try {
      return await task();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

const archiveQueue = createSemaphore(config.archiveConcurrency);

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function ttlText() {
  const seconds = config.tokenTtlSeconds;
  if (seconds % 60 === 0) {
    const minutes = seconds / 60;
    return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  }
  return `${seconds} seconds`;
}

function processingEmbed(status) {
  return new EmbedBuilder()
    .setColor(PROCESSING_COLOR)
    .setTitle('Preparing your download...')
    .setDescription(status);
}

function failureEmbed(text) {
  return new EmbedBuilder()
    .setColor(FAILURE_COLOR)
    .setTitle('Download failed')
    .setDescription(text);
}

// Resolves a text query against the local library first, reusing the existing FTS5/fuzzy search.
async function findLocalTrack(query, trace) {
  const result = await searchCachedMusic(query, listAllCachedTracksUnique(), trace);
  const track = result.track;
  if (!track) return null;
  if (!(await fileIsReadable(track.filePath))) return null;
  return { track, matchSource: result.source || 'lexical' };
}

// Resolves a URL to a local track by its video ID. A library record whose audio file has gone
// missing is not usable locally; the caller may re-acquire it.
async function findLocalTrackByUrl(url, trace) {
  const videoId = extractYouTubeVideoId(url);
  if (!videoId) return null;
  const track = trace.measure(
    'cache_lookup',
    () => getTrackFromCache({ id: videoId }),
    (found) => ({ cache: found ? 'hit' : 'miss' }),
    { lookup: 'youtube-id' }
  );
  if (!track) return null;
  if (!(await fileIsReadable(track.filePath))) return { track, missingAudio: true, videoId };
  return { track, matchSource: 'youtube-id', videoId };
}

// Describes a video that the library does not have yet, so the archive can keep the real title.
async function describeForAcquisition({ videoId, url, trace }) {
  try {
    const { metadata } = await fetchMetadataWithFallback(url, { trace });
    return {
      videoId: metadata.realId || videoId,
      displayTitle: metadata.realTitle || metadata.id,
      artist: metadata.artist || null,
      album: metadata.album || null,
      artworkUrl: metadata.thumbnail || null,
      url: metadata.url || url,
      duration: metadata.duration || null,
      music: null
    };
  } catch (error) {
    throw metadataFailure(error);
  }
}

async function searchYouTubeMusic(query, trace) {
  const { track, reason } = await getMusicResolver().search(query, { trace });
  if (!track) return { reason };
  return {
    videoId: track.musicId,
    displayTitle: track.title,
    artist: track.artist || null,
    album: track.album || null,
    artworkUrl: track.artworkUrl || null,
    url: `https://www.youtube.com/watch?v=${track.musicId}`,
    music: track
  };
}

// Runs the existing acquisition pipeline and persists the result exactly like a play request
// does, minus everything playback-related.
async function acquireTrack({ videoId, described, trace, onStatus }) {
  onStatus('Acquiring audio...');
  const titleSan = sanitizeTitle(described.displayTitle || videoId) || videoId;
  const url = described.url || `https://www.youtube.com/watch?v=${videoId}`;
  let result;
  try {
    result = await downloadTrack({
      id: videoId,
      url,
      titleSan,
      filenameTemplate: `${videoId}_${titleSan}.%(ext)s`,
      trace
    });
  } catch (error) {
    throw acquisitionFailure(error);
  }
  if (!(await fileIsReadable(result.filePath))) {
    throw new DownloadError('audio-unavailable', 'The audio for this track isn’t available.');
  }

  const videoTrack = {
    id: videoId,
    title: described.displayTitle,
    videoTitle: described.displayTitle,
    titleSan,
    url,
    duration: described.duration,
    displayTitle: described.displayTitle,
    thumbnail: described.artworkUrl,
    artist: described.artist
  };
  let musicMetadata = described.music;
  if (!musicMetadata) {
    musicMetadata = await getMusicResolver()
      .resolve({ id: videoId, duration: described.duration || null }, { trace })
      .catch((error) => {
        console.warn('[Download] YouTube Music lookup failed:', error.message);
        return null;
      });
  }
  const libraryTrack = applyMusicMetadata(
    normalizeTrack({ ...videoTrack, filePath: result.filePath }),
    musicMetadata
  );
  addTrackToCache(libraryTrack);
  try {
    await indexCachedTrack(libraryTrack);
  } catch (error) {
    console.warn('[Download] Search index sync deferred:', error.message);
  }
  scheduleEmbedding(libraryTrack);
  return libraryTrack;
}

// One archive per request, written into a parts folder and moved into place only when complete,
// so a crash never leaves a half archive that looks finished.
async function buildArchive({ track, requestId, trace }) {
  const root = downloadDirectory();
  await fsp.mkdir(root, { recursive: true });
  const partsDirectory = path.join(root, PARTS_DIRECTORY);
  await fsp.mkdir(partsDirectory, { recursive: true });

  const usage = await getStorageUsage();
  if (usage > config.maxStorageBytes) {
    throw new DownloadError(
      'storage-full',
      'The server is temporarily out of download space. Please try again later.'
    );
  }

  const title = getTrackTitle(track);
  const archiveName = `${sanitizeArchiveName(title)}.zip`;
  const entryName = `${sanitizeArchiveName(title)}${path.extname(track.filePath) || ''}`;
  const partsPath = path.join(partsDirectory, `${requestId}.zip`);
  const finalPath = path.join(root, `${requestId}.zip`);

  const archiveStartedAt = Date.now();
  try {
    const { archiveSize } = await archiveQueue(() =>
      createArchive({
        outPath: partsPath,
        entries: [{ name: entryName, filePath: track.filePath }]
      })
    );
    await fsp.rename(partsPath, finalPath);
    trace.record('archive_generation', Date.now() - archiveStartedAt, { bytes: archiveSize });
    return {
      archiveName,
      archivePath: `${requestId}.zip`,
      archiveSize,
      archiveMs: Date.now() - archiveStartedAt
    };
  } catch (error) {
    await fsp.unlink(partsPath).catch(() => {});
    console.error('[Download] Archive generation failed:', error.message);
    throw new DownloadError(
      'archive-failed',
      'Something went wrong while preparing the archive. Please try again later.'
    );
  }
}

function successEmbed({ track, archiveSize, downloadUrl }) {
  const title = getTrackTitle(track);
  const artist = track.artist || null;
  const embed = new EmbedBuilder()
    .setColor(PROCESSING_COLOR)
    .setTitle('Download ready')
    .setDescription(artist ? `**${title}**\n*${artist}*` : `**${title}**`)
    .addFields(
      {
        name: 'Source',
        value: track.__downloadSource === 'acquired' ? 'Newly Acquired' : 'Local Library',
        inline: true
      },
      { name: 'Format', value: 'ZIP', inline: true },
      { name: 'Size', value: formatBytes(archiveSize), inline: true },
      { name: 'Link expires', value: ttlText(), inline: true }
    )
    .setFooter({ text: `This download link expires in ${ttlText()}.` });
  const artwork = track.artworkUrl || track.thumbnail;
  if (artwork) embed.setThumbnail(artwork);
  const button = new ButtonBuilder()
    .setStyle(ButtonStyle.Link)
    .setLabel('Download ZIP')
    .setURL(downloadUrl);
  return { embed, components: [new ActionRowBuilder().addComponents(button)] };
}

// The full workflow behind both `download` and `download <query>`. Never touches playback.
async function prepareDownload({ message, query, receivedAt }) {
  if (!config.enabled) {
    try {
      await message.reply({
        embeds: [failureEmbed('The download service is disabled on this server.')]
      });
    } catch {
      // The channel may have gone away between the command and the reply.
    }
    return;
  }
  const trace = createTrace({ receivedAt });
  const startedAt = Date.now();
  const urlQuery = queryIsUrl(query);
  recordDownloadFeatureCommand({ type: urlQuery ? 'url' : 'search' });

  let statusMessage;
  try {
    statusMessage = await message.reply({
      embeds: [processingEmbed('Checking music library...')]
    });
  } catch (error) {
    console.error('[Download] Could not send the status message:', error.message);
    return;
  }
  const update = async (status) => {
    try {
      await statusMessage.edit({ embeds: [processingEmbed(status)] });
    } catch (error) {
      console.warn('[Download] Could not update the status message:', error.message);
    }
  };

  const repository = new DownloadRepository();
  const token = randomBytes(32).toString('base64url');
  let requestId;
  try {
    requestId = repository.create({
      traceId: trace.id,
      userId: message.author.id,
      username: message.author.username,
      token,
      maxRequests: config.maxRequestsPerToken
    });
  } catch (error) {
    console.error('[Download] Could not register the request:', error.message);
    try {
      await statusMessage.edit({
        embeds: [failureEmbed('Something went wrong. Please try again later.')]
      });
    } catch (replyError) {
      console.warn('[Download] Could not send the failure message:', replyError.message);
    }
    return;
  }

  const fail = async (error) => {
    const downloadError =
      error instanceof DownloadError
        ? error
        : new DownloadError('temporary-failure', 'Something went wrong. Please try again later.');
    console.error(
      `[Download] Request ${trace.id} failed (${downloadError.reason}):`,
      error instanceof DownloadError ? error.userMessage : error.message
    );
    repository.markFailed(requestId);
    recordDownloadFeaturePreparation({
      success: false,
      durationMs: Date.now() - startedAt,
      reason: downloadError.reason
    });
    try {
      await statusMessage.edit({ embeds: [failureEmbed(downloadError.userMessage)] });
    } catch (replyError) {
      console.warn('[Download] Could not send the failure message:', replyError.message);
    }
  };

  try {
    let track;
    let source;
    if (urlQuery) {
      const local = await findLocalTrackByUrl(query, trace);
      if (local?.missingAudio) {
        // The record exists but its file is gone; re-acquire under the same ID.
        const described = await describeForAcquisition({
          videoId: local.videoId,
          url: `https://www.youtube.com/watch?v=${local.videoId}`,
          trace
        });
        update('Resolving track...');
        track = await acquireTrack({ videoId: local.videoId, described, trace, onStatus: update });
        source = 'acquired';
      } else if (local) {
        track = local.track;
        source = 'local';
      } else {
        const linkType = classifyYouTubeUrl(query);
        if (linkType === 'playlist') {
          throw new DownloadError(
            'unsupported-source',
            'Playlists cannot be downloaded one by one yet. Try a single track link.'
          );
        }
        const videoId = extractYouTubeVideoId(query);
        if (!videoId) {
          throw new DownloadError(
            'unsupported-source',
            'That source is not supported. Try a YouTube link or a song name.'
          );
        }
        update('Resolving track...');
        const described = await describeForAcquisition({
          videoId,
          url: query,
          trace
        });
        track = await acquireTrack({ videoId, described, trace, onStatus: update });
        source = 'acquired';
      }
    } else {
      const local = await findLocalTrack(query, trace);
      if (local) {
        track = local.track;
        source = 'local';
      } else {
        update('Resolving track...');
        const musicResult = await searchYouTubeMusic(query, trace);
        const described =
          musicResult.videoId ||
          (await describeForAcquisition({
            videoId: null,
            url: `ytsearch1:${query}`,
            trace
          }));
        if (!described.videoId) {
          throw new DownloadError(
            'track-not-found',
            'Couldn’t find that track. Try a different name or link.'
          );
        }
        track = await acquireTrack({
          videoId: described.videoId,
          described,
          trace,
          onStatus: update
        });
        source = 'acquired';
      }
    }

    track.__downloadSource = source;
    update('Preparing ZIP archive...');
    const archive = await buildArchive({ track, requestId, trace });
    repository.linkTracks(requestId, [getTrackKey(track)]);

    const now = new Date();
    const expiresAt = new Date(now.getTime() + config.tokenTtlSeconds * 1000);
    repository.markReady(requestId, {
      archivePath: archive.archivePath,
      archiveFilename: archive.archiveName,
      archiveSize: archive.archiveSize,
      readyAt: now,
      expiresAt
    });

    if (!config.publicBaseUrl) {
      throw new DownloadError(
        'not-configured',
        'The download service is not configured on this server. Please contact the administrator.'
      );
    }
    const downloadUrl = `${config.publicBaseUrl}/download/${token}`;
    const payload = successEmbed({
      track,
      archiveSize: archive.archiveSize,
      downloadUrl
    });
    await statusMessage.edit({ embeds: [payload.embed], components: payload.components });

    recordDownloadFeaturePreparation({
      success: true,
      source,
      durationMs: Date.now() - startedAt,
      archiveMs: archive.archiveMs,
      archiveSize: archive.archiveSize
    });
    console.log(
      `[Download] Prepared request ${trace.id} (${source}, ${archive.archiveSize} bytes, ${archive.archiveMs}ms archive)`
    );
  } catch (error) {
    await fail(error);
  }
}

module.exports = {
  DownloadError,
  prepareDownload,
  queryIsUrl,
  formatBytes,
  sanitizeArchiveName
};
