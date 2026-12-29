// index.js
require('dotenv').config();
const sodium = require('libsodium-wrappers');
const { generateDependencyReport } = require('@discordjs/voice');
const { Client, GatewayIntentBits, Partials } = require('discord.js');

const { handleMessage } = require('./src/commands/commandHandler');
const {
  PLAYER_CUSTOM_ID_PREFIX,
  handlePlayerInteraction
} = require('./src/services/playerUiService');
const { destroyAllConnections, disconnectIfChannelEmpty } = require('./src/core/sessionManager');
const { listAllCachedTracksUnique } = require('./src/core/musicIndex');
const { initializeCachedSearch, closeCachedSearch } = require('./src/services/cacheSearchService');
const { closeEmbeddingQueue } = require('./src/services/embeddingService');
const { closeDatabase } = require('./src/database/store');
const { latencyMonitor } = require('./src/services/latencyService');
const { config: downloadConfig } = require('./src/core/downloadConfig');
const {
  startDownloadHttpServer,
  stopDownloadHttpServer,
  startDownloadMaintenance,
  stopDownloadMaintenance
} = require('./src/services/downloadHttpService');
const {
  cancelAllDownloads,
  handleDownloadInteraction
} = require('./src/services/musicDownloadService');
const { exec } = require('child_process');

const TOKEN = process.env.TOKEN;
const useAria2c = process.env.USE_ARIA2C_FOR_VIDEO_FALLBACK;
const lastFmApiKey = process.env.LASTFM_API_KEY;
const useCookies = process.env.USE_COOKIES;

if (!TOKEN || !useAria2c || !lastFmApiKey || !useCookies) {
  console.error('TOKEN is missing. Add TOKEN=... to .env file.');
  process.exit(1);
}

function stopBgutilContainer() {
  console.log('[bgutil] Stopping container...');
  exec('docker stop bgutil-pot', (err) => {
    if (err) {
      console.log('[bgutil] Failed to stop container (maybe not running)');
    } else {
      console.log('[bgutil] Container stopped.');
    }
  });
}

// One handler per signal: process.exit() would prevent any later handler from running.
async function shutdown(reason) {
  console.log(reason);
  latencyMonitor.stop();
  // Records the final playback statistics, so it must run before the database closes.
  destroyAllConnections();
  closeEmbeddingQueue();
  closeCachedSearch();
  cancelAllDownloads();
  stopDownloadMaintenance();
  await stopDownloadHttpServer().catch(() => {});
  closeDatabase();
  stopBgutilContainer();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('\n[Shutdown] Caught SIGINT (Ctrl+C)'));
process.on('SIGTERM', () => shutdown('[Shutdown] SIGTERM received'));

// Discord Client
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages
  ],
  partials: [Partials.Channel]
});

latencyMonitor.start(client);

client.once('ready', () => {
  console.log(`[Ready] Logged in as ${client.user.tag}`);
  console.log(generateDependencyReport());
});

// Discord.js also reports rejected async listeners here; without a listener they end the process.
client.on('error', (error) => {
  console.error('[Discord] Client error:', error);
});

client.on('messageCreate', (message) => {
  // Tüm logic commandHandler içinde
  handleMessage(client, message);
});

client.on('interactionCreate', async (interaction) => {
  try {
    if (await handleDownloadInteraction(interaction)) return;
  } catch (error) {
    console.error('[Download] Interaction failed:', error);
    return;
  }
  if (!interaction.isButton() || !interaction.customId.startsWith(PLAYER_CUSTOM_ID_PREFIX)) return;
  const finishMeasurement = latencyMonitor.measureCommand(interaction, [
    'reply',
    'deferReply',
    'deferUpdate',
    'update'
  ]);
  try {
    await handlePlayerInteraction(interaction);
  } catch (error) {
    console.error('[Player UI] Interaction failed:', error);
  } finally {
    finishMeasurement();
  }
});

client.on('voiceStateUpdate', async (oldState, newState) => {
  const guild = newState.guild || oldState.guild;
  const guildId = guild?.id;
  if (!guildId) return;

  try {
    await disconnectIfChannelEmpty(guildId, guild);
  } catch (error) {
    console.error('[Voice] Could not handle voice state update:', { guildId }, error);
  }
});

// Başlat
(async () => {
  await sodium.ready; // AEAD/XChaCha20 hazır olsun
  initializeCachedSearch(listAllCachedTracksUnique()).catch((error) => {
    console.warn('[Lexical Search] Startup indexing failed:', error.message);
  });
  if (downloadConfig.enabled) {
    if (!downloadConfig.publicBaseUrl) {
      console.warn(
        '[Download Link] DOWNLOAD_PUBLIC_BASE_URL is missing or invalid; downloads are refused.'
      );
    }
    try {
      await startDownloadHttpServer();
      // Removes what an earlier run left behind before any new archive can exist.
      await startDownloadMaintenance();
    } catch (error) {
      console.error('[Download Link] Could not start the download service:', error.message);
    }
  }
  client.login(TOKEN);
})();
