# Discord Music Bot – Personal Edition

## Overview

This is a **personal-use Discord music bot** built using **Node.js**, **Discord.js**, and **yt-dlp**.  
It allows users to play, queue, pause, skip, and cache YouTube audio directly in a voice channel, with smart caching and offline playback support.

> This project is designed **only for personal and educational purposes**.  
> It is **not intended for public distribution or commercial use**.

## Features

- **Play music** directly from YouTube or by keyword search  
  (`!play <song name or YouTube URL>`)

- **Smart cache system**
  - Downloads and stores media in `data/music/`
  - Replays cached songs instantly without re-downloading
  - Filenames automatically include both the **video ID** and **song title**
  - Searches cached title/artist fields with SQLite FTS5 and RapidFuzz before searching online
  - Also finds cached songs by a quoted line of their lyrics

- **Measured YouTube recovery pipeline**
  - Metadata tries without cookies first, then retries with `cookies.txt`
  - Downloads start with preferred audio-only and progressively try broader modes
  - Every download mode is tried without cookies before its cookie fallback, or the other way
    round with `USE_COOKIES=true`
  - Request, cache, metadata, download and real playback analytics persist across restarts

- **Infinite cache playback**
  - `!cache` starts endless random playback of your cached library
  - `!cache off` disables the loop

- **Playback control**
  - `!skip` → skip current track
  - `!pause` / `!resume` → control playback
  - `!stop` → clear queue and stop player

- **Synchronized lyrics**
  - `l` toggles LRCLIB lyrics for the current server session; a song without lyrics just shows none
  - Lyrics start at the current playback position and stay synchronized through pause/resume

- **Downloadable ZIP links**
  - `download <song name or URL>` packs a track into a ZIP and replies with a short-lived HTTPS link
  - A playlist link becomes one ZIP, with progress in Discord and a bounded number of requests
  - The library is searched first; a track that is missing is acquired with the normal pipeline
  - Tokens are stored only as SHA-256 hashes, every token has a global request limit, and link
    previews, HEAD requests and Range requests never bypass it

- **Voice channel integration**
  - Automatically connects and stays synced with the voice channel
  - Supports DM binding (`!bind`, `!unbind`, `!use <guildId> <channelId>`)

- **Offline operation**  
  Once cached, tracks can be played back even without an internet connection.

- **Persistent metadata**
  - Tracks are named in the format:
    ```
    <videoID>_<sanitizedTitle>.mp3
    ```
  - The bot automatically reconstructs the YouTube URL at startup:  
    `https://www.youtube.com/watch?v=<videoID>`

## Setup Instructions

### 1. Requirements

Ensure you have the following installed:

- Node.js (v22.13 or later)
- ffmpeg
- yt-dlp
- A Discord bot token

### 2. Environment File

Create a `.env` file in your project root and add your bot token:

```
TOKEN=your_discord_bot_token_here
```

### 3. Install Dependencies

Install the required Node.js packages:

```bash
npm install discord.js libsodium-wrappers dotenv
```

_(Optional but recommended: install **aria2c** for faster downloads.)_

### 4\. Start the Bot Locally

Docker Desktop must be running. The `prestart` script starts the PO-token provider
container and publishes it at `127.0.0.1:4416`; the bot then starts on the host:

```bash
npm start
```

Do not set `BGUTIL_BASE_URL` for a normal local run. Its local default is
`http://127.0.0.1:4416`.

### 5\. Run Everything with Docker Compose

```bash
docker compose up --build -d
```

Inside Compose, `docker-compose.yml` explicitly sets
`BGUTIL_BASE_URL=http://bgutil-pot:4416`, using Docker's internal service name.
This is intentionally different from the local address.

### Benchmark YouTube metadata and download performance

Run this on the same server/container that runs the bot. It invokes the same
metadata and download pipeline as `!play`, records each audio format/recovery
mode separately, and writes a Markdown and JSON report below
`benchmark-results/`:

```bash
npm run benchmark:youtube -- 'artist - song title' --runs=3
```

For a text request, it uses `ytsearch1:` exactly like the first `!play`/`p`
request; a YouTube URL is passed through directly. By default it tests
metadata and all download modes once both without cookies and with
`cookies.txt`. The cookie scenario is clearly marked as skipped if that file
is absent; no cookie contents are ever written to the report. Downloads are
deleted after timing, and never enter the music cache. Use `--no-download` for
only metadata or `--keep` to retain the test media.

To check whether the account in `cookies.txt` is recognized as signed in and as Premium, and to
compare its downloads with anonymous ones, run this with one to three video IDs. It prints no
cookies, tokens or URLs, and works without rebuilding the container:

```bash
docker compose exec -T discord-bot node - VIDEO_ID < scripts/compare-auth.js
```

## Folder Structure

The project directory structure should be:

```
project/
├── data/                            # Persistent bot data (Docker bind mount)
│   ├── bot.sqlite                   # Library, lyrics, metadata lookup cache and statistics
│   ├── downloads/                   # Temporary ZIP archives for download links (auto-cleaned)
│   ├── music/                       # Audio/video media and resumable downloads
│   └── cache/
│       └── search.sqlite            # Rebuildable SQLite FTS5 search index
│
├── src/
│   ├── commands/
│   │   └── commandHandler.js         # All Discord commands (!play, !stop, !skip, etc.)
│   │
│   ├── core/
│   │   ├── binaries.js               # Platform-aware ffmpeg / yt-dlp resolver
│   │   ├── musicIndex.js             # Music library: lookups, updates, media scan
│   │   ├── playlist_feeder.js        # Feeds playlist items into queue over time
│   │   ├── playlist_scraper.js       # Extracts playlist items (URL → track list)
│   │   ├── sessionManager.js         # Voice sessions, players, queues
│   │   └── youtubeMetadata.js        # Metadata fetcher (yt-dlp flat extraction)
│   │
│   ├── database/                     # SQLite schema, repositories and JSON import
│   │
│   ├── utils/
│       ├── playlistUtils.js          # Playlist detection & helper utilities
│       └── titleUtils.js             # Title sanitizing, parsing, filename helpers
│
├── index.js                          # Application entry point (bot bootstrap)
│
├── .env                              # Environment variables (DISCORD_TOKEN, etc.)
└── README.md

```

## Usage Commands

| Command                      | Description                                      |
| :--------------------------- | :----------------------------------------------- |
| `!play <query>`              | Play a song by title or URL                      |
| `!queue`                     | Show the current queue                           |
| `!skip`                      | Skip current song                                |
| `!pause` / `!resume`         | Pause or resume playback                         |
| `!stop`                      | Stop and clear the queue                         |
| `!bind` / `!unbind`          | Bind or unbind DM commands to a voice channel    |
| `!use <guildId> <channelId>` | Manually set DM binding                          |
| `!cache`                     | Play similar songs from the library endlessly    |
| `!cache off`                 | Stop after the current song and the queue        |
| `l`                          | Toggle synchronized lyrics                       |
| `download`                   | Ask for a song name or URL, then prepare a ZIP   |
| `download <query>`           | Prepare a ZIP link for a song, link or playlist  |
| `download cancel`            | Cancel your downloads that are being prepared    |
| `!stats` / `stats`           | Show pipeline and playback analytics             |

## Technical Notes

### URL Persistence

- Each file’s name **encodes its YouTube ID**.
- On startup, the bot automatically **reconstructs the YouTube URL** for cached tracks.

### Audio Quality

- **`yt-dlp`** downloads the **`bestaudio`** format.
- Downloads are cached as they are. During playback **`ffmpeg`** re-encodes them to Opus at
  about 96 kbps.
- `OPUS_PASSTHROUGH=true` in `.env` (off by default) sends the Opus audio of cached `.webm` files
  to Discord without re-encoding it. Files that do not qualify, such as `.m4a`, files over 16 MiB
  or unusual packet lengths, still play through `ffmpeg`. The log shows `[Playback]
  audio=passthrough` or `audio=ffmpeg` with the reason. It uses more upload bandwidth, up to about
  270 kbps for Premium audio. Set it to `false` and restart to go back; cached files are unchanged.

### Performance

- Uses parallel downloaders (**`aria2c`** if available).
- Runtime analytics are stored in `data/bot.sqlite`, which persists through the
  Docker volume. It records success/failure counts, timings, error classifications, fallback
  usage, downloaded bytes, cache hits, and tracks started/completed/skipped/stopped.
- Utilizes **in-memory caching** for fast responses.
- Uses local SQLite FTS5 BM25 and character trigram retrieval, followed by field-aware
  RapidFuzz scoring. Search synchronizes metadata updates and removals automatically.
- `npm run rebuild:search` rebuilds the derived `data/cache/search.sqlite` index and cleans obsolete files.
- Links to a single video need one `yt-dlp` run, which describes the video before it transfers the
  audio. If that run reports nothing, the video is looked up and downloaded separately as before.
  Only links that do not show whether they are a playlist, such as `watch?v=…&list=…`, are checked.
- Autoplay prepares the next song, including its lyrics, as soon as a song starts and the queue is
  empty, at most one song ahead. Queued songs always play first. A failed preparation is repeated
  once, about 60 seconds before the song ends.
- Autoplay first looks for a similar song in the library, see [Similarity autoplay](#similarity-autoplay).
  The next point is about its search on YouTube, which follows when there is none.
- Autoplay excludes exact recent-history matches and uses lexical similarity for diversity.
  `AUTOPLAY_LEXICAL_REJECT_THRESHOLD` (default `0.93`) and
  `AUTOPLAY_LEXICAL_PENALTY_START` (default `0.83`) control its existing diversity behavior.
- `!stats` includes in-memory latency metrics for the previous 180 seconds. Existing
  persistent request/playback analytics remain separate.

### Performance logging

Set `PERF_LOGGING=true` in `.env` and recreate the container (`docker compose up -d`) to log
how long each stage takes between receiving a play command and the player starting. It is off
by default. Lines go to stdout:

```
[PERF][req-1a2b3c4d] metadata                       421.3 ms  elapsed=440.8ms status=ok includes_search=true attempts=1
[PERF][req-1a2b3c4d] CRITICAL_PATH setup=9.1ms library_search=12.0ms music_search=310.4ms audio=1190.2ms ...
[PERF][req-1a2b3c4d] SUMMARY total=1548.0ms outcome=playing cache_hit=false playback=immediate voice_ready=true track=<id>
```

```sh
docker logs -f discord-music-bot 2>&1 | grep --line-buffered '\[PERF\]'  # follow live
docker logs discord-music-bot 2>&1 | grep 'req-1a2b3c4d'                 # one request
docker logs --since 24h discord-music-bot 2>&1 | grep 'PERF.*SUMMARY'    # totals
docker logs discord-music-bot 2>&1 | grep -E 'PERF.*status=(failed|cancelled)'
```

- The first number is the stage's own duration; `elapsed` is the time since the command when it
  ended, so a stage started at `elapsed - duration`. Stages nest and overlap: do not add them up.
- `CRITICAL_PATH` lists what playback was waiting for, one phase after the other. Only these phases
  add up to `total`, so shortening one of them makes the song start sooner.
- `background=true` marks stages playback never waits for: Discord status messages and lyrics.
- `status` is `ok`, `failed`, `cancelled` or `skipped`; lookups also report `cache=hit|miss`.
- `metadata` includes the YouTube search for text requests because yt-dlp does both in one
  process. `audio_ready` covers all download attempts. `discord_status` is how
  long Discord took to answer; updates that became outdated meanwhile are not sent.
- Autoplay adds `autoplay_discovery` (choosing the song), `autoplay_prefetch` (total preparation,
  with `cache=hit|miss` and `ready_before_end`), `autoplay_transition` (silence between the previous
  song and the autoplay song) and `autoplay_invalidated` (a prepared song that was not used, with the
  `reason`). `docker logs discord-music-bot 2>&1 | grep 'PERF.*autoplay_'` lists them.
- Similarity adds `autoplay_selection_ms` to autoplay requests. Analyzing a new song logs
  `embedding_model_load_ms`, `audio_decode_ms`, `embedding_inference_ms`, `embedding_total_ms`,
  `similarity_compute_ms` and `graph_update_ms`, all in the background.
- yt-dlp runs are broken down using the output they already print. Each line has
  `process=metadata|download` and `attempt=N`, and appears when that run ends or as it happens:
  - `process_spawn`, `process_first_output`, `process_startup` (launch until extraction starts)
  - `remote_prepare`, split into `remote_request` lines (web page, player API, PO token, JS challenge)
  - `format_resolution`, including one `format_test` per `--check-formats` test download
  - `transfer_wait` (format chosen until first media bytes), `transfer`, `post_processing`
  - `ad_detected` and `required_wait`: YouTube announced an ad to that player `client`, so yt-dlp
    sleeps before downloading. `transfer_wait` includes the sleep as `required_wait_ms` and the
    actual connection time as `network_ms`
  - `process_exit` (last output until exit), `process_cleanup` (exit until pipes closed), `process_total`
  - `filesystem` for the bot's own file checks; `op=stat-output` has the exact file size
- `status=unavailable` means nothing observable reveals that duration. Metadata runs print only
  their result, so their startup, request and format stages are unavailable; `process_result` is
  the time until that result starts arriving. yt-dlp never reports its own file operations.
- `music_search` is the YouTube Music search, with the `fallback` reason or the `missing` metadata
  fields. `SUMMARY` adds `provider`, `fallback` and `external_requests` (API calls and yt-dlp
  runs before playback); its `total` is the time to first audio.
- `*_queue_wait` is time spent behind other requests and in the rate-limit gap.
- `ffmpeg_init` is only the process launch. Decoding up to the first packet is in `player_playing`.
- Queued tracks log `queue_wait`, and their summary adds `total_without_queue_wait`. The summary
  is printed when the track finally starts, or when it is removed from the queue.
- `Playing` is a server-side proxy for first audio. The player can report it before the voice
  connection is ready; the summary then has `voice_ready=false`, and the later
  `playing_voice_wait` line's `elapsed` shows when audio could actually be sent.
- Lyrics are searched while the audio downloads: `lyrics_prepare` covers that search, and
  `lyrics_persist` the write once the track itself is stored. `lyrics` is how long the player
  waited for them, usually nothing after `prepared=true`. They may be logged after the summary.

## Similarity autoplay

Autoplay continues with songs from the library that sound like the last one. Essentia's pretrained
Discogs-EffNet model turns the audio of each song into 1280 numbers; titles and artists are not used.
Everything runs locally on the CPU.

### Analyze the library

```sh
docker compose build discord-bot     # installs Essentia and the model, and tests them
docker compose stop discord-bot && cp -a data data-backup-embeddings
docker compose up -d                 # also adds the new database tables

docker compose exec discord-bot npm run embeddings:benchmark             # optional, reads only
docker compose exec discord-bot npm run embeddings:analyze -- --dry-run  # optional
docker compose exec discord-bot npm run embeddings:analyze
docker compose exec discord-bot npm run embeddings:status
docker compose exec discord-bot npm run embeddings:similar -- 'song title or video ID'
docker compose exec discord-bot npm run clusters:fit                     # see Clusters below
```

To use all six cores for a large library, analyze six songs at once with one thread each. Several
workers with one thread are faster than one worker with several:

```sh
docker compose exec -e EMBEDDING_WORKERS=6 -e EMBEDDING_THREADS=1 discord-bot npm run embeddings:analyze
```

The bot can play music meanwhile. Ctrl+C stops after the current songs, and a second one at once; run
the command again to continue. Without a terminal (`exec -T`, or after a lost SSH connection) Ctrl+C
only ends the Docker client and the analysis continues in the container; stop it there with
`docker compose exec discord-bot pkill -TERM -f scripts/embeddings.js`. Songs without a readable audio file are reported and tried again by the next run. Only new
songs, changed files and other model versions are analyzed; `--force` repeats all of them, and
`--track VIDEO_ID` or `--limit N` select some. Songs downloaded later are analyzed automatically.

### How it works

- Each song points to its 15 nearest neighbors by cosine similarity. The edges are directed: a
  neighbor does not have to point back. The graph is exact, and updates repair it by themselves.
- Autoplay picks one of the neighbors at random, preferring closer ones. It leaves out recently
  played and queued songs, near-identical recordings, missing files, and songs shorter than one or
  longer than ten minutes. With fewer than three left, neighbors of neighbors are considered too.
- If nothing suitable remains, or the last song has not been analyzed, autoplay searches on YouTube
  as before. Once the library is analyzed, autoplay therefore mostly replays the library.
- A song that was just downloaded is not analyzed yet when it starts, so a song from YouTube is
  prepared first. Once the analysis is done, a similar song from the library replaces it.
- Library mode (`!cache`) starts with a random song and then chooses in the same way, after a skip as
  well as at the end of a song. It needs no autoplay and never leaves the library: if nothing suitable
  remains, a random library song follows. Songs that were queued by hand come first.
- Autoplay and library mode replace each other: turning one on ends the other.
- The bot analyzes in a separate low-priority process, which starts five seconds after a download
  and ends after five idle minutes. It always handles one song at a time.
- Each worker is a process with its own copy of the model and its own CPUs, taken from those the
  container may use. If there are not enough, fewer workers or threads are used. Workers only
  calculate; one process writes all results and updates the graph after every 25 songs.
- Only one analysis runs at a time. New downloads wait for a bulk analysis or a benchmark to end, and
  the other way around, so no song is analyzed twice (`data/cache/analysis.lock`).

The log has a line for each choice and one when that song starts, with the details as JSON:

```sh
docker logs discord-music-bot 2>&1 | grep -E '\[Autoplay\] (selection|playback)'
```

- `selection`: the `mode` (`autoplay` or `library`), the reference and selected song, `source`
  (`similarity-graph`, `external-search`, or in library mode `library-random`),
  `eligible_candidates`, `similarity`, both clusters, `cluster_bonus_applied` and, without a graph
  choice, the `fallback_reason`: `no-reference` (first song), `similarity-disabled`, `reference-not-in-library`, `reference-not-analyzed`,
  `no-eligible-neighbor` or `similarity-error`.
- `playback`: `audio_cache` (`hit` or `miss`), `prefetched`, and `selection_reused` when the song had
  been chosen before it was needed. `selected_id` and `played_id` are the same.

| Variable in `.env`              | Default | Meaning                                                    |
| :------------------------------ | :------ | :--------------------------------------------------------- |
| `MUSIC_SIMILARITY`              | `true`  | `false` turns similar songs and automatic analysis off     |
| `SIMILARITY_NEIGHBORS`          | `15`    | Neighbors per song; run `embeddings:analyze` after changes |
| `AUTOPLAY_RECENT_WINDOW`        | `30`    | Songs before one may repeat, at most half of the library   |
| `AUTOPLAY_MIN_SIMILARITY`       | `0.6`   | Less similar songs are never chosen                        |
| `AUTOPLAY_TEMPERATURE`          | `0.05`  | Higher is more random, lower prefers the closest songs     |
| `AUTOPLAY_DUPLICATE_SIMILARITY` | `0.985` | From here on, two files count as the same recording        |
| `MUSIC_CLUSTERING`              | `true`  | `false` ignores clusters and stops assigning new songs     |
| `MUSIC_CLUSTER_COUNT`           | `5`     | Clusters, 1 to 100; run `clusters:fit` after changes       |
| `MUSIC_CLUSTER_SEED`            | `42`    | Makes a fit repeatable; run `clusters:fit` after changes   |
| `AUTOPLAY_CLUSTER_BONUS`        | `0.1`   | Extra weight of the same cluster, 0 to 10; `0` is neutral  |
| `EMBEDDING_WORKERS`             | `1`     | Songs that `embeddings:analyze` handles at once            |
| `EMBEDDING_THREADS`             | `2`     | CPU cores used by each worker                              |
| `EMBEDDING_AFFINITY`            | `true`  | `false` lets workers run on any CPU                        |
| `EMBEDDING_TIMEOUT_SECONDS`     | `900`   | Gives up on a single file after this time                  |

Recreate the container with `docker compose up -d` after changing them. `embeddings:status` prints how
similar neighbors are in this library, which helps to choose the two similarity limits.

### Clusters

K-Means groups the analyzed songs by sound. Autoplay slightly prefers songs from the cluster of the
last one: with the default bonus their weight is 1.10 times as high. All other rules come first, the
similarity itself does not change, and songs of other clusters stay possible. Clusters overlap and
are not genres. Without a fit, autoplay works as before.

```sh
docker compose exec discord-bot npm run clusters:fit        # first fit, and every later one
docker compose exec discord-bot npm run clusters:status
docker compose exec discord-bot npm run clusters:benchmark  # optional, reads only
```

- The bot does not need a restart after a fit, which waits for a running analysis. If it fails, the
  previous clusters stay.
- New and changed songs join the nearest cluster right after their analysis, in the background. The
  clusters themselves only change with `clusters:fit`; repeat it when the library has grown a lot.
- `docker logs discord-music-bot 2>&1 | grep 'Similar track'` shows the clusters of both songs, the
  similarity, whether the bonus was applied, and the weight before and after it.
- `clusters:benchmark` simulates listening sessions with bonuses from 0 to 0.20 on the stored graph.
  `--walks`, `--steps` and `--seed` change them. It shows what a bonus changes, not whether the music
  fits better.

### Benchmark the analysis

```sh
# EMBEDDING_WORKERS and EMBEDDING_THREADS as configured, with 24 songs
docker compose exec discord-bot npm run embeddings:benchmark
# Compare combinations; `all` stands for 1x2,1x6,2x3,3x2,4x1,5x1,6x1
docker compose exec discord-bot npm run embeddings:benchmark -- --configs all --tracks 24
```

It analyzes different songs from the whole library with the same worker pool and stores nothing.
Loading the models, the analysis and the graph are timed separately. More `--tracks` are more
precise and take longer. Peak memory adds up the highest value of every worker, so it is an upper
limit; FFmpeg is not included. Values marked as estimates are extrapolated from the sample.

To go back to an older version of the bot, restore the backup: it refuses a newer database.

Essentia is licensed under AGPL-3.0. Its models are available under CC BY-NC-SA 4.0, for
non-commercial use. The image downloads both; neither is part of this repository.

## Music downloads

`download` (or `!download`) turns a song or a playlist into one ZIP archive that can be fetched over
HTTPS. It never touches playback: no voice connection, no queue, no player.

- `download <song name, YouTube link or YouTube playlist link>` starts right away.
- `download` on its own asks what to download. The next message of the same user answers it before
  any command router sees it, so a song name can never trigger a playback command. `cancel` aborts,
  and the prompt expires after `DOWNLOAD_SESSION_TIMEOUT_SECONDS`.
- `download cancel`, or the button below a playlist's progress, cancels a running request.

A video link that carries a playlist (`watch?v=…&list=PL…`) means the playlist, as it does for `p`.
One opened from an endless mix (`list=RD…`) means the video. Spotify playlists are not supported.

### How it works

1. Every track is looked up in the library first: by name with the same search as playback, by video
   ID for links and playlists, and by video ID again once a name led to a video.
2. Missing tracks are acquired with the pipeline of `!play` and stored in the library like any other
   download. All requests share one queue (see below).
3. `ffmpeg` converts the audio to MP3 (192 kbit/s), one process per track and as many at once as
   there are CPU cores, at a lower priority than playback. A track counts as done in the progress
   when its MP3 is. The library keeps the original files; tracks that are MP3 already stay as is.
4. The MP3 files are streamed into a ZIP with normal compression (DEFLATE, zlib's default level), so
   memory use does not depend on the size. MP3 is compressed already, so this saves only a few
   percent. The archive gets its final name only when complete.
5. The bot replies with a **Download ZIP** button pointing at
   `<DOWNLOAD_PUBLIC_BASE_URL>/download/<token>`. The lifetime of the link starts now.

One track gives `<artist> - <title>.zip`, several give `<Discord username> icin <count> muzik.zip`.
Files inside are named `<artist> - <title>.mp3`. The artist is left out when it is
unknown or already part of the title. Names keep Unicode and stay below 255 bytes.

A track that fails does not end a playlist. The result is then marked as partial and shows how many
tracks are missing. When every track fails there is no archive and no link.

### Acquisition queue

- At most `DOWNLOAD_ACQUISITION_CONCURRENCY` acquisitions run at once in the whole bot, and two never
  start within `DOWNLOAD_ACQUISITION_INTERVAL_MS`. Listing a playlist and searching count as well.
- Requests take turns, so a single song does not wait for somebody's playlist. A track that several
  requests need is acquired once.
- Playback never waits in this queue. While it downloads something itself, it takes places from it.
- Network problems are retried with growing, randomized delays. Refusals are not.
- A rate limit pauses the whole queue, for as long as the provider says when it does. The bot does
  not try another account or client instead. If the pause would exceed
  `DOWNLOAD_ACQUISITION_MAX_PAUSE_SECONDS`, or limits keep coming, waiting tracks count as failed.

`node scripts/benchmark-downloads.js` measures playlists of 1 to 100 tracks against a simulated
provider, without network access and without touching the library.

### Security model

- The token is 32 random bytes, base64url. Only its SHA-256 hash reaches the database, so a leaked
  database cannot hand out archives, and the raw token is never logged or recorded in analytics.
- Every token accepts `DOWNLOAD_MAX_REQUESTS_PER_TOKEN` downloads **in total**, counted by one
  atomic SQLite update shared by all clients.
- HEAD requests and link-preview bots (Discord, Twitter, WhatsApp, Slack, search engines, …) never
  consume a request and never receive the archive body; they only prove the link resolves.
- Range requests are answered with the full body as `200`: a resumed or interrupted transfer always
  counts exactly once and can never be used to fetch extra copies.
- Unknown or malformed tokens get `404`; expired links get `410`; exhausted tokens get `429`. An
  ended link is remembered for a day, without its archive.
- Responses carry `Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff`.

### Temporary files

- Every request has its own folder `_temp_download_<Discord username>_<timestamp>` in `DOWNLOAD_DIR`,
  with its MP3 files and its archive. A request therefore needs about twice the size of its archive.
- A maintenance pass removes the whole folder once the link has expired (10 minutes by default) or is
  exhausted. A failed or cancelled request removes its folder at once. The pass never removes one
  during a transfer or while its request is being prepared. A transfer ends when it makes no
  progress for `DOWNLOAD_TRANSFER_IDLE_SECONDS`, or after `DOWNLOAD_TRANSFER_MAX_SECONDS` in total.
- Whatever a crash left behind is removed at the next start, before the bot accepts commands.
- Only regular files named `music-download-<number>.zip` (or `.zip.part`) and
  `music-download-<number>-<number>.mp3`, or recorded in the bot's own table, are ever deleted, and
  folders only when empty. The bot refuses to use a `DOWNLOAD_DIR` that contains the application or
  the library data, or overlaps the music or cache directory, also when it does so through a link.
- The space for an archive and its converted tracks is reserved before they are written, so
  simultaneous requests cannot exceed `DOWNLOAD_MAX_STORAGE_BYTES` together.

### Configuration

All variables are optional and read once at startup. Without a valid `DOWNLOAD_PUBLIC_BASE_URL` every
request is refused before any work is done.

| Variable | Default | Purpose |
| :-- | :-- | :-- |
| `DOWNLOAD_ENABLED` | `true` | `false` turns the command and the HTTP server off. |
| `DOWNLOAD_PUBLIC_BASE_URL` | empty | Public address of the links, e.g. `https://music.example.com`. |
| `DOWNLOAD_HTTP_PORT` | `8097` | Internal HTTP port of the archive server. |
| `DOWNLOAD_TOKEN_TTL_SECONDS` | `600` | Link lifetime from readiness (minimum 30). |
| `DOWNLOAD_MAX_REQUESTS_PER_TOKEN` | `5` | Downloads accepted per token (minimum 1). |
| `DOWNLOAD_TRANSFER_IDLE_SECONDS` | `60` | Ends a transfer without progress (minimum 5). |
| `DOWNLOAD_TRANSFER_MAX_SECONDS` | `3600` | Ends any transfer after this time (minimum 60). |
| `DOWNLOAD_DIR` | `<data dir>/downloads` | Where temporary archives live. |
| `DOWNLOAD_CLEANUP_INTERVAL_MS` | `60000` | Maintenance pass interval (minimum 5000). |
| `DOWNLOAD_CONVERSION_CONCURRENCY` | CPU cores | MP3 conversions at the same time (at most 64). |
| `DOWNLOAD_ARCHIVE_CONCURRENCY` | `2` | ZIP archives built at the same time. |
| `DOWNLOAD_MAX_ARCHIVE_BYTES` | 1 GiB | Largest single archive (at most 4095 MiB). |
| `DOWNLOAD_MAX_STORAGE_BYTES` | 2 GiB | All temporary archives together. |
| `DOWNLOAD_SESSION_TIMEOUT_SECONDS` | `60` | Lifetime of the interactive prompt (minimum 10). |
| `DOWNLOAD_MAX_ACTIVE_PER_USER` | `2` | Requests one user can have in preparation. |
| `DOWNLOAD_MAX_PLAYLIST_TRACKS` | `100` | Longer playlists are refused. |
| `DOWNLOAD_PROGRESS_INTERVAL_MS` | `2500` | Least time between progress edits (minimum 1000). |
| `DOWNLOAD_ACQUISITION_CONCURRENCY` | `2` | Acquisitions at the same time (at most 8). |
| `DOWNLOAD_ACQUISITION_INTERVAL_MS` | `500` | Least time between two starts. |
| `DOWNLOAD_ACQUISITION_MAX_RETRIES` | `3` | Retries per track, `0` for none (at most 10). |
| `DOWNLOAD_ACQUISITION_MAX_PAUSE_SECONDS` | `300` | Longest pause a request waits for. |

`!stats` reports the feature separately from playback. Every finished request also writes one
`[Download] dl-…` line with its numbers to the log, whether or not `PERF_LOGGING` is on.

### Deployment

The bot serves the archives on an internal HTTP port and never opens a public port itself. Docker
Compose publishes it on the host's loopback interface only. The token in the URL is the only
credential, so whatever forwards requests should not log full addresses.

With a Cloudflare Tunnel, let `cloudflared` on the host forward the public hostname to that port and
set `DOWNLOAD_PUBLIC_BASE_URL` in `.env` to the same hostname:

```yaml
# ~/.cloudflared/config.yml
ingress:
  - hostname: music.example.com
    service: http://127.0.0.1:8097
  - service: http_status:404
```

`docker/nginx-download.conf` is an alternative for servers that run Nginx.

Downloads use the same acquisition pipeline as playback and are subject to the same copyright rules
as everything else in this bot. Only share what you are allowed to share.

## Legal Notice

This bot is created **solely for personal, non-commercial use**.

It is intended as a **technical learning project** to understand:

- How Discord bots operate
- How audio streaming and caching work
- How to integrate third-party tools like `yt-dlp` and `ffmpeg` in Node.js

All rights to any downloaded or streamed content belong to their respective copyright holders. Please respect the **YouTube Terms of Service** and **Discord Developer Policies** when using this bot.

**_Do not share, host publicly, or distribute copyrighted material without permission._**

## AI Acknowledgment

This bot and documentation were partially generated and refined using **GPT-5, Gemini 2.5 Flash**, which assisted in structuring, debugging, and optimizing the Node.js codebase. The implementation and purpose, however, remain entirely personal and educational.

## Author

**Arda Katrancıoğlu**

Computer Science & Engineering student at TU Delft

## License

### MIT License - Personal Use Only

Copyright (c) 2025 Arda Katrancıoğlu

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to use the Software for **personal, educational, or research purposes only**, subject to the following conditions:

- The Software shall not be used for any **commercial purposes**.
- The Software shall not be **redistributed, sublicensed, or hosted publicly**.
- All copyright notices and this permission notice shall be included in all copies.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.

## Storage

All persistent state lives in one SQLite database, `data/bot.sqlite`:

| Tables                 | Contents                                                           |
| :--------------------- | :----------------------------------------------------------------- |
| `tracks`               | Library. `id` is a stable internal key, `video_id` the YouTube ID  |
| `track_artists`        | Structured artists of a track, in order                            |
| `track_lyrics`         | One complete TTML document per track, with source and status       |
| `track_embeddings`     | One audio embedding per track, with its model and file fingerprint |
| `track_neighbors`      | Similarity graph: the nearest neighbors of each track              |
| `cluster_fit`          | Settings, embedding model and time of the last K-Means fit         |
| `clusters`             | The centroid of each cluster                                       |
| `track_clusters`       | The cluster of each analyzed track                                 |
| `music_metadata_cache` | Cached YouTube Music lookups, including confirmed misses           |
| `analytics_*`          | Counters, per-strategy attempts and errors, the last 200 events    |
| `legacy_imports`       | Which JSON and lyrics files were imported, with their hash         |

Audio stays on disk and is referenced by path. `cache/search.sqlite` is a separate,
disposable index derived from `tracks` and `track_lyrics`.

- Only `src/database/` contains SQL for this data. Commands and services use
  `musicIndex`, `analyticsService` and the metadata resolver.
- Schema changes are appended to `src/database/schema.js` and applied at startup.
- WAL mode with `synchronous=NORMAL`: a power cut can lose the most recent changes but does
  not corrupt the database. Keep `data/` on a local disk, not a network share.
- To back up, stop the bot and copy `data/`. A copy of `bot.sqlite` alone, taken while the
  bot is running, can miss recent changes that are still in `bot.sqlite-wal`.

### Migrate from the JSON files

Earlier versions stored `index.json`, `cache/youtube-music-cache.json` and
`stats/analytics.json`. The bot refuses to start while any of them has not been imported:

```sh
docker compose stop discord-bot
cp -a data data-backup
docker compose build discord-bot
docker compose run --rm --no-deps discord-bot npm run migrate:sqlite -- --dry-run
docker compose run --rm --no-deps discord-bot npm run migrate:sqlite
docker compose run --rm --no-deps discord-bot npm run migrate:lyrics
docker compose up -d
```

The import runs in one transaction and compares every stored record with its source before
committing; any difference cancels it. Duplicates are merged (the first one wins, as lookups
always behaved), and everything skipped or changed is listed as a note. A corrupt library
stops the import. A corrupt lookup cache or statistics file is reported and starts empty.

The JSON files are only read and never deleted, and are not used afterwards. Rerunning is
safe: imported files are skipped. The search index is reused as it is. To roll back, stop
the bot and run the previous version; it continues from the JSON files, without anything
added since the migration. After rolling back, delete `bot.sqlite` (and its `-wal`/`-shm`
files) before migrating again, otherwise the newer JSON changes are ignored.

### Migrate lyrics files

Earlier versions stored lyrics as `lyrics/<video-id>.ttml`. The bot refuses to start while
such files exist that have not been imported, because it would otherwise download them again:

```sh
docker compose stop discord-bot
cp -a data data-before-lyrics
docker compose build discord-bot
docker compose run --rm --no-deps discord-bot npm run migrate:lyrics -- --dry-run
docker compose run --rm --no-deps discord-bot npm run migrate:lyrics
docker compose up -d
```

The dry run performs the whole migration on a temporary copy of the database. The real one
runs in a single transaction and compares every stored document with its file, byte for byte.
A file belongs to the track that recorded its path, or otherwise to the track with its video
ID. Nothing is downloaded. These cases are listed as notes and counted:

| Count          | Meaning                                                              |
| :------------- | :------------------------------------------------------------------- |
| `malformed`    | Not UTF-8 or not readable by the bot; it looked these up again before |
| `orphaned`     | No track uses the file                                               |
| `superseded`   | The track already uses another file                                  |
| `conflicting`  | The database has different lyrics, which are kept                    |
| `missingFiles` | A track refers to a file that does not exist                         |
| `sharedFiles`  | Several tracks use the same file; each receives a copy               |

The files are never changed and are not used afterwards, so they serve as a backup. Rerunning
is safe and imports files that were added or repaired since. The lyrics search index is built
at the next start. The previous bot version cannot open the upgraded database: to roll back,
stop the bot, restore the copy of `data/` and run the previous version.

## Music library v2

Playback and downloads continue to use the original YouTube recording and existing audio
paths. YouTube Music metadata is resolved through `youtubei.js`; no Python service or
additional music metadata provider is used. The existing Spotify playlist importer and
Last.fm recommendation feature are unchanged.

The library is stored in `data/bot.sqlite`. `BOT_DATA_DIR` changes the data root.
`MUSIC_INDEX_PATH` can still name a legacy index file; the database is kept beside it. Media is stored in the
sibling `music/` directory and derived data in `cache/`. Docker mounts
`./data` at `/app/data`. A track has this shape (values are illustrative):

```json
{
  "id": "bpOSxM0rNPM",
  "title": "Do I Wanna Know?",
  "artist": "Arctic Monkeys",
  "artists": [{ "id": "UC-KTRBl9_6AX10-Y7IKwKdw", "name": "Arctic Monkeys" }],
  "album": "AM",
  "year": 2013,
  "videoTitle": "Arctic Monkeys - Do I Wanna Know? (Official Video)",
  "titleSan": "Arctic_Monkeys_-_Do_I_Wanna_Know_(Official_Video)",
  "filePath": "/existing/path/to/audio.webm",
  "url": "https://www.youtube.com/watch?v=bpOSxM0rNPM",
  "duration": 266,
  "artworkUrl": null,
  "musicId": "pqrUQrAcfo4",
  "metadataSource": "youtube-music",
  "lyricsOffset": 0
}
```

Unknown scalar metadata uses `null`. `artists` and `metadataSource` are optional and
added on a successful resolution. Existing application fields such as `thumbnail`
and `lyricsOffset` are retained. For unrecognized recordings, `title` retains the
original fallback title and `artist`/`album` remain empty; it is not a verified song
identity. Legacy filename-only records cannot recover punctuation or an exact video
title that was never saved. Existing malformed legacy IDs are preserved rather than
silently changing their identities; the filename parser now correctly reads exactly
11 ID characters for new records.

### Artist and channel links

Artist names in the player panel, queue lists and status messages link to their YouTube Music
profile, each artist separately. Links are derived from the channel IDs already stored in
`track_artists`, so the existing library needs no migration and playback makes no extra
request. Only valid `UC…` channel IDs and trusted provider URLs are used; without one the name
stays plain text. Embed footers cannot contain links.

The uploader of a video (`uploader`, `uploaderId`, `uploaderUrl`) is stored separately for new
downloads and is never treated as the artist. Older records gain it when `yt-dlp` next runs
for them anyway.

### Search order

Text requests are answered by the local library, then YouTube Music songs, then regular YouTube.
Links skip the search and always play exactly the linked video.

A YouTube Music song is used only when its title, artist and version fit the request. A remix,
live, cover or slowed version that YouTube Music does not offer is searched on regular YouTube
instead of being replaced by the original. Repeating a request plays the same song from the
library; paste a link to choose another upload.
The song's metadata comes with the search result, and its audio uses the normal download
pipeline. If that download fails, regular YouTube is searched once.

When YouTube refuses requests (HTTP 403 or 429), YouTube Music is paused for 15 minutes, doubling
up to 4 hours. Three other failures in a row pause it for one minute.

```sh
npm run compare:search                      # offline check of song selection
npm run compare:search -- --live --limit 12 # compare both providers, slowly; stops when refused
```

### Metadata enrichment

Import JSON data first (see [Storage](#storage)) and stop the bot, then run:

```sh
# Preview without network requests or changes.
npm run migrate:library -- --dry-run --offline

# Enrich up to 20 unresolved tracks per run.
npm run migrate:library -- --batch-size 20

# Repeat to continue; resolved tracks are retained.
npm run migrate:library -- --batch-size 20

# Rebuild the local lexical search database.
npm run rebuild:search
```

Options: `--index /path/to/index.json`, `--dry-run`, `--offline`,
`--batch-size N`, `--offset N` (zero-based track position), and
`--overwrite-metadata` (explicitly replace existing artist/title corrections).
Dry runs can perform lookups unless `--offline` is supplied, but write no files.
Network failures leave entries usable and retryable. Confirmed negative matches are
cached for one day; successful metadata for 30 days in `bot.sqlite`.
Metadata lookups are serialized with a minimum gap and at most one retry. Optional
song searches require a directly verified identity, the same title/version and artist
set, and a duration within eight seconds. Unrelated watch-playlist recommendations
are never used. A linked counterpart can supply the song identity without changing
which recording plays. Release years come from music/album metadata, not upload dates.

Before the first change, a `bot.sqlite.backup-<timestamp>-<uuid>` copy preserves the
database. Each track commits separately, so interrupted runs resume. Restore a backup only
while the bot is stopped, after removing `bot.sqlite-wal` and `bot.sqlite-shm`. No audio file
is renamed, removed, or downloaded.

### Lyrics and search

Lyrics are stored in `track_lyrics` as complete TTML documents; `status` is `synced` or
`plain`, and `source` is `NULL` when unknown. No persistent not-found flag exists. Existing source timestamps and offsets survive migration.
TTML uses the W3C namespace, standard timing attributes, Unicode/XML escaping,
line ends from the next distinct timestamp or available recording duration, and
untimed paragraphs for plain lyrics. Real structured word times can be stored as
spans; line-only LRCLIB results never receive invented word times. The parser supports
this generated TTML subset, not arbitrary TTML styling or parent-relative timing.

`src/core/trackIdentity.js` derives the searched title and artist by comparing the stored
metadata with the original video title. `src/core/lyricsMatching.js` plans at most six
progressively broader searches and stops at the first reliable synchronized result. Remixes,
live, acoustic, slowed and similar versions never receive the lyrics of another version.
Diagnostics report `failure` as `identity-not-parsed`, `no-search-results`,
`no-compatible-candidate` (with each rejection), `lyrics-unavailable`, `plain-lyrics-only` or
`api-error`.

```sh
npm run regression:lyrics -- --out report.json --failures  # offline, 690 annotated records
npm run check:lyrics-live -- --limit 10                    # optional, queries LRCLIB
```

Lyrics consumers parse stored TTML to runtime arrays. Missing or corrupt lyrics trigger
a new LRCLIB lookup with clean title, artist, album and playable duration. Plain lyrics
are shown without synchronized highlighting. Failed lookups are cached only briefly
in memory, allowing later retries. New candidates with a duration difference over eight
seconds, unrelated title/artist, or timestamps beyond the playable recording are
rejected. Duration agreement cannot detect equal-length edits or guarantee alignment;
no automatic timing shift is applied, and the existing offset controls remain available.

Search uses two local SQLite FTS5 indexes: word/prefix BM25 and character trigrams.
The top 100 combined candidates are reranked using RapidFuzz token similarity,
corpus IDF, query coverage, unmatched-token penalties, and exact phrase bonuses.
Query tokens are assigned independently to title or artist, with relevance weights
based on those assignments. Metadata words (including live, remix and cover) are
retained and treated like any other words. No version-specific penalties apply.
Punctuation, case, accents and whitespace normalize consistently; non-Latin letters
are retained. Trigrams cover partial words and misspellings; short misspelled words
also expand against the indexed vocabulary. One-/two-character substrings use a
bounded SQLite fallback because the trigram tokenizer cannot index them.

Confidence requires score >= 0.80, weighted query quality >= 0.80, coverage >= 0.85,
and a top-two score margin >= 0.045. Ambiguous or weak matches fall back to the
existing YouTube search flow. Scores are relevance measures, not probabilities.
Artist-only queries may be ambiguous when several songs share that artist.

Only when no title or artist matches, and the result is not ambiguous, the query is looked up
in the lyrics. A third FTS5 trigram index holds the visible text of each song as one document.
A match needs at least four different words quoted exactly, or six words that RapidFuzz rates
90% similar to a passage, and it must fit a single song; anything less continues to YouTube.
Two characters count as a word in scripts without spaces. The index is brought up to date
before every lyrics search, and `rebuild:search` recreates it.

SQLite is bundled in Node; Node >= 22.13 is required (Docker uses Node 22).
`cache/search.sqlite` is derived from `bot.sqlite`, updates incrementally, and can be
recreated without changing metadata, lyrics or audio. No external search service
or model download is needed. Old embedding files are no longer used.

`npm test` runs deterministic mocked API, storage, migration, lexical search,
latency, and playback regressions against temporary libraries.

### Move the old library to the new data layout

Stop the bot before renaming or migrating its mounted directory. On the Linux server,
run these commands from the project directory after deploying the updated source:

```sh
docker compose stop discord-bot

# Rename the host folder before Compose creates/mounts ./data.
# GNU mv -T refuses to nest downloadedMusic inside a pre-existing data directory.
mv -T downloadedMusic data

docker compose build discord-bot
docker compose run --rm --no-deps discord-bot npm run migrate:layout -- --dry-run
docker compose run --rm --no-deps discord-bot npm run migrate:layout
docker compose run --rm --no-deps discord-bot npm run migrate:sqlite
docker compose run --rm --no-deps discord-bot npm run migrate:lyrics
docker compose run --rm --no-deps discord-bot npm run rebuild:search
docker compose up -d
```

Run the host-folder rename once. If the folder is already called `data`, skip that
step. On macOS, use `mv downloadedMusic data` only when `data` does not already exist.
Update any explicit old `MUSIC_INDEX_PATH` setting to `/app/data/index.json` in Docker.

`migrate:layout` moves existing media (including MP4s and unfinished `.part` downloads)
into `music/`, and updates indexed audio paths to the actual data location. It retains
filenames, IDs, metadata, lyrics references, and lyric file contents. Existing
`.bot-data` and root-level support files move into `cache/` and `stats/`; the following
search rebuild removes old derived databases and recognized backups. The layout
migration itself does not create permanent backups or delete obsolete cache files.

All destination media conflicts and missing indexed files are checked before moving.
The source index remains unchanged until all media moves succeed, then is replaced
atomically. Rerunning resumes interrupted moves and is safe on an already migrated
library. Active SQLite indexes cause migration to stop until the bot is stopped.
Unrelated personal files are retained. `--index /path/to/index.json` supports another
library; `--playback-root /app/data` can set the recorded paths when migrating from
outside the container. `--dry-run` previews the migration without writes.

For a new installation, the bot creates the new directories automatically. For a
legacy library, run the layout migration before starting the updated bot.

### Docker: prepare an existing server library

Keep the server's existing library data, including its index, media, lyrics and caches. Deploy the updated source code and install the server's `.env` and
`cookies.txt` beside `docker-compose.yml`. These credentials are excluded from the image.
If you do not use cookies, create an empty `cookies.txt` before running Compose.

`USE_COOKIES=true` in `.env` downloads with the signed-in account first, which gives a Premium
account its audio formats and no wait for ads. An anonymous download follows when that fails for a
recoverable reason, but not when YouTube limits requests or restricts the video. Without a usable
sign-in the bot warns once and downloads anonymously; replacing `cookies.txt` is picked up by the
next download. With `false`, the default, the account is only used after an anonymous attempt fails.
Every download logs a `[Download]` line with `auth`, `premium`, `format`, `required_wait`, `duration`
and `fallback`. Only downloads follow this setting; metadata lookups stay anonymous first.

Run from that directory on the server:

```sh
docker compose stop discord-bot
docker compose build discord-bot

# Once, when upgrading from the JSON files.
docker compose run --rm --no-deps discord-bot npm run migrate:sqlite

# Once, when lyrics are still stored as files.
docker compose run --rm --no-deps discord-bot npm run migrate:lyrics

# Optional preview; no metadata network requests and no file changes.
docker compose run --rm --no-deps discord-bot npm run prepare:library -- --dry-run --offline --relocate-audio

# Process the full index (including a 550-entry library), then build the lexical index.
docker compose run --rm --no-deps discord-bot npm run prepare:library -- --relocate-audio

docker compose up -d
docker compose logs -f discord-bot
```

`prepare:library` performs path repair, YouTube Music enrichment and lexical indexing
in that order. There is no default track limit. It uses the same backup, request
throttling and checkpoint behavior as `migrate:library`. Rerun the command after an
interruption; it reuses completed metadata and search entries. Recognized metadata corrections
are preserved unless `--overwrite-metadata` is explicitly supplied. Non-music videos
and unrecognized songs keep their fallback titles and remain in the library.

`--relocate-audio` is for changing machines or entering Docker: if an old absolute audio
path is missing, it looks for the same filename in the data directory, or a single audio
file with the same video ID. Only an existing file can replace the old path. No audio
is downloaded or renamed. The old path is retained in the database backup. If audio is
still missing, preparation reports a nonzero exit code after saving completed work.

To limit one run to 50 unresolved metadata lookups, add `--batch-size 50`. To start at
another position, add `--offset 50` (zero-based). A full preparation without these flags
is simplest for an established library. It can take several minutes depending on
YouTube responses; unsuccessful recognition does not imply the video is a song.

The database, media and `cache/search.sqlite` remain in the host's mounted
`data` folder. Compose `up` starts the bot; run preparation beforehand
when enriching an existing library. For an already-enriched server library, run:

```sh
docker compose stop discord-bot
docker compose build discord-bot
docker compose run --rm --no-deps discord-bot npm run rebuild:search
docker compose up -d
```

The rebuild also moves legacy YouTube Music cache and analytics files into `cache/`
and `stats/`, then
permanently removes recognized `index.json.backup*`/`index.json.bak` files, obsolete
`embeddings.jsonl` files and their recognized backups, and the old root-level search
database after verifying the new index. Audio, old TTML files, `index.json`, unrelated
files and differently named backups are left in place. If both an existing root cache
and its organized counterpart differ, both are retained and a warning is printed.
Stop the bot before this command so it does not keep using the old file locations.
If either search database is open by another process, the command stops without
removing files; stop the bot and try again.
A later library migration can create a fresh safety backup; the next rebuild removes it.
The previous Docker model-cache volume is no longer mounted or used and is not deleted. Discord's native linked embed title displays
**Do I Wanna Know? – Arctic Monkeys** when artist metadata exists; videos without
artist metadata display their original title.

### Latency diagnostics in `!stats`

The stats reply includes AVG, P90, P99 (milliseconds), and sample count for:

- Discord gateway: latest heartbeat round-trip reading, sampled once per second
  while connected. Samples are observations of the latest reading, not extra pings;
  consecutive values can repeat until Discord supplies another heartbeat result.
- Event loop lag: the lateness of a once-per-second timer. A stall produces one
  delayed sample; missed ticks are not fabricated.
- Command response: command dispatch to the first successful reply or interaction
  acknowledgment (including Discord REST time). Failed replies are not samples.
- Command processing: dispatch to handler completion, including later work after
  the initial response. The currently executing stats command enters the next window.

All timing uses a monotonic clock. Measurements expire after 180 seconds, including
while idle. AVG is available with one sample, P90 with ten, P99 with one hundred;
otherwise `n/a` is shown with the sample count. Percentiles use nearest rank.
Only a small timer and rolling arrays run in the background; sorting occurs when
stats are requested. Latency measurements are never persisted to analytics JSON,
SQLite, logs, or an external monitoring service. A high gateway RTT suggests network
or Discord latency; high loop lag points to local blocking; high processing time
with a quick first response points to work after acknowledgment.
