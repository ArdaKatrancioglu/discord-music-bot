// Ordered schema migrations. PRAGMA user_version stores how many have been applied.
// Never edit a released entry; append a new one instead.
const MIGRATIONS = [
  `
  -- id is the stable internal key; AUTOINCREMENT guarantees it is never reused.
  -- video_id is NULL only for media whose filename carries no YouTube ID.
  CREATE TABLE tracks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id TEXT UNIQUE,
    title TEXT NOT NULL,
    artist TEXT,
    album TEXT,
    year INTEGER,
    video_title TEXT NOT NULL,
    display_title TEXT,
    title_san TEXT NOT NULL,
    file_path TEXT,
    url TEXT,
    duration REAL,
    thumbnail TEXT,
    artwork_url TEXT,
    music_id TEXT,
    metadata_source TEXT,
    lyrics_path TEXT,
    lyrics_offset REAL,
    extra TEXT
  );
  CREATE INDEX tracks_file_path ON tracks(file_path);
  CREATE INDEX tracks_title_san ON tracks(title_san);

  CREATE TABLE track_artists (
    track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    artist_id TEXT,
    name TEXT NOT NULL,
    PRIMARY KEY (track_id, position)
  ) WITHOUT ROWID;

  -- Lookups happen before a track joins the library, so this cannot reference tracks.
  -- metadata is an opaque cached response; NULL records a confirmed negative match.
  CREATE TABLE music_metadata_cache (
    video_id TEXT PRIMARY KEY,
    fetched_at INTEGER NOT NULL,
    metadata TEXT
  ) WITHOUT ROWID;

  CREATE TABLE analytics_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE analytics_counters (
    scope TEXT NOT NULL,
    name TEXT NOT NULL,
    value REAL NOT NULL,
    PRIMARY KEY (scope, name)
  ) WITHOUT ROWID;
  CREATE TABLE analytics_attempts (
    pipeline TEXT NOT NULL,
    cookie_mode TEXT NOT NULL,
    strategy TEXT NOT NULL,
    name TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    successes INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    total_duration_ms INTEGER NOT NULL DEFAULT 0,
    total_bytes INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (pipeline, cookie_mode, strategy)
  ) WITHOUT ROWID;
  CREATE TABLE analytics_attempt_errors (
    pipeline TEXT NOT NULL,
    cookie_mode TEXT NOT NULL,
    strategy TEXT NOT NULL,
    classification TEXT NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY (pipeline, cookie_mode, strategy, classification),
    FOREIGN KEY (pipeline, cookie_mode, strategy)
      REFERENCES analytics_attempts(pipeline, cookie_mode, strategy) ON DELETE CASCADE
  ) WITHOUT ROWID;
  CREATE TABLE analytics_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    type TEXT NOT NULL,
    details TEXT NOT NULL
  );

  -- One row per JSON file already transferred, so an import can never run twice.
  CREATE TABLE legacy_imports (
    source TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL,
    records INTEGER NOT NULL,
    imported_at TEXT NOT NULL
  ) WITHOUT ROWID;
  `,
  `
  -- One complete TTML document per track. source and source_id are NULL when unknown, as for
  -- lyrics imported from files. tracks.lyrics_path is only read by that import from now on.
  CREATE TABLE track_lyrics (
    track_id INTEGER PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
    ttml TEXT NOT NULL,
    source TEXT,
    source_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('synced', 'plain')),
    updated_at TEXT NOT NULL
  );
  `,
  `
  -- Audio embeddings: normalized little-endian Float32 values. The file columns show whether the
  -- audio changed; size and time avoid hashing files that were not touched.
  CREATE TABLE track_embeddings (
    track_id INTEGER PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
    embedding BLOB NOT NULL,
    dimensions INTEGER NOT NULL CHECK (length(embedding) = dimensions * 4),
    model_name TEXT NOT NULL,
    model_version TEXT NOT NULL,
    file_sha256 TEXT NOT NULL,
    file_size INTEGER NOT NULL,
    file_mtime_ms REAL NOT NULL,
    analyzed_at TEXT NOT NULL
  );

  -- Directed edges from a track to its nearest neighbors, weighted by cosine similarity.
  CREATE TABLE track_neighbors (
    track_id INTEGER NOT NULL REFERENCES track_embeddings(track_id) ON DELETE CASCADE,
    neighbor_id INTEGER NOT NULL REFERENCES track_embeddings(track_id) ON DELETE CASCADE,
    similarity REAL NOT NULL,
    PRIMARY KEY (track_id, neighbor_id),
    CHECK (track_id <> neighbor_id)
  ) WITHOUT ROWID;
  CREATE INDEX track_neighbors_neighbor ON track_neighbors(neighbor_id);

  -- Changes with every embedding or edge, so that a graph update calculated outside a
  -- transaction notices when another process was faster.
  CREATE TABLE similarity_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL
  );
  INSERT INTO similarity_state(id, revision) VALUES(1, 0);
  CREATE TRIGGER track_embeddings_deleted AFTER DELETE ON track_embeddings BEGIN
    UPDATE similarity_state SET revision = revision + 1;
  END;
  `,
  `
  -- The last K-Means fit of the embeddings; no row until the first one. cluster_count is the
  -- requested number, a small library can have fewer. Replaced together with both tables below.
  CREATE TABLE cluster_fit (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL,
    cluster_count INTEGER NOT NULL,
    seed INTEGER NOT NULL,
    model_name TEXT NOT NULL,
    model_version TEXT NOT NULL,
    track_count INTEGER NOT NULL,
    inertia REAL NOT NULL,
    iterations INTEGER NOT NULL,
    fitted_at TEXT NOT NULL
  );

  -- Centroids are means of normalized embeddings, in the same format, but not normalized.
  CREATE TABLE clusters (
    id INTEGER PRIMARY KEY,
    centroid BLOB NOT NULL,
    dimensions INTEGER NOT NULL CHECK (length(centroid) = dimensions * 4)
  );

  CREATE TABLE track_clusters (
    track_id INTEGER PRIMARY KEY REFERENCES track_embeddings(track_id) ON DELETE CASCADE,
    cluster_id INTEGER NOT NULL REFERENCES clusters(id) ON DELETE CASCADE
  );
  CREATE INDEX track_clusters_cluster ON track_clusters(cluster_id);

  -- An assignment is only valid for the embedding it was calculated from.
  CREATE TRIGGER track_embeddings_changed AFTER UPDATE OF embedding ON track_embeddings BEGIN
    DELETE FROM track_clusters WHERE track_id = NEW.track_id;
  END;
  `,
  `
  -- Music download feature. One row per download request; the raw download token is never
  -- stored, only its SHA-256 hash, so a database leak cannot hand out archives. The request
  -- limit is global per token and counted atomically in accepted_requests. Tracks are linked
  -- through a normalized table so future batch downloads need no schema change; a track removed
  -- from the library leaves the request (and its archive) intact.
  CREATE TABLE download_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    -- Correlation id shared with the request's perf logs and analytics events.
    trace_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    username TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('preparing', 'ready', 'failed', 'expired')),
    -- Basename inside the download directory, never a path; the user-facing filename may differ.
    archive_path TEXT,
    archive_filename TEXT,
    archive_size INTEGER,
    created_at TEXT NOT NULL,
    ready_at TEXT,
    -- The expiry timer starts here, not at creation.
    expires_at TEXT,
    accepted_requests INTEGER NOT NULL DEFAULT 0,
    max_requests INTEGER NOT NULL
  );
  CREATE INDEX download_requests_expiry ON download_requests(status, expires_at);

  CREATE TABLE download_request_tracks (
    request_id INTEGER NOT NULL REFERENCES download_requests(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    track_id INTEGER REFERENCES tracks(id) ON DELETE SET NULL,
    PRIMARY KEY (request_id, position)
  ) WITHOUT ROWID;
  CREATE INDEX download_request_tracks_track ON download_request_tracks(track_id);
  `
];

module.exports = { MIGRATIONS };
