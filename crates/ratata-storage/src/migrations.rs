//! SQLite DDL migrations for `core.db` and `events.db`.

use crate::analytics::{bitmap_chunk_and_bit, encode_bitmap_words, BITMAP_CHUNK_WORDS};
use crate::codec::PropsCodec;
use crate::error::StorageError;
use crate::ingest::extract_flag_exposure_from_zstd;
use crate::pool::PersonMergeResolver;
use chrono::Utc;
use ratata_core::{PersonId, ProjectId};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use std::collections::HashMap;

/// Current `core.db` schema migration version.
pub const CORE_SCHEMA_VERSION: i64 = 1;
/// Internal `schema_migrations` marker version for one-time `person_event_first_seen` and
/// `flag_exposure_events` backfill from `events.db`.
const CORE_PERF_BACKFILL_VERSION: i64 = 2;
/// Internal `schema_migrations` marker version for one-time `daily_person_bitmaps` backfill
/// from `daily_person_rollups`.
const CORE_BITMAP_BACKFILL_VERSION: i64 = 3;
/// `core.db` M4 migration version for `idx_replay_segments_staging` and `session_persons`.
pub const CORE_M4_REPLAY_VERSION: i64 = 4;
/// Project report definitions and board layouts in `core.db`.
pub const CORE_DASHBOARD_VERSION: i64 = 5;
/// Current `events.db` schema migration version (stored in `PRAGMA user_version`).
pub const EVENTS_SCHEMA_VERSION: i64 = 1;

/// `TEMP VIEW events_v` created on every attached read-only connection BEFORE `PRAGMA query_only = 1`.
pub const CREATE_TEMP_EVENTS_V_SQL: &str = r#"
CREATE TEMP VIEW IF NOT EXISTS events_v AS
SELECT
    e.id,
    e.project_id,
    ratata_uuid(e.uuid) AS uuid,
    en.name             AS event,
    e.event_name_id,
    e.person_id,
    e.ts_ms,
    e.seq,
    e.group_id_0,
    e.group_id_1,
    e.group_id_2,
    e.group_id_3,
    e.group_id_4,
    ratata_json(e.props_zstd) AS properties,
    en.name             AS event_name,
    (SELECT pdi.distinct_id
     FROM main.person_distinct_ids pdi
     WHERE pdi.project_id = e.project_id AND pdi.person_id = e.person_id
     ORDER BY pdi.created_at_ms ASC, pdi.distinct_id ASC
     LIMIT 1)           AS distinct_id,
    ratata_json(e.props_zstd) AS props_json
FROM events_db.events e
JOIN main.event_names en ON en.id = e.event_name_id;
"#;

const CORE_V1_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS schema_migrations (
    version       INTEGER PRIMARY KEY,
    name          TEXT    NOT NULL,
    applied_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    name            TEXT    NOT NULL,
    slug            TEXT    UNIQUE,
    timezone        TEXT    NOT NULL DEFAULT 'UTC',
    retention_days  INTEGER NOT NULL DEFAULT 90 CHECK (retention_days >= 1),
    replay_ttl_days INTEGER NOT NULL DEFAULT 7  CHECK (replay_ttl_days >= 1),
    created_at_ms   INTEGER NOT NULL,
    updated_at_ms   INTEGER NOT NULL
);

-- [SECRET] Blocked by M4 Datasette SQL Console set_authorizer
CREATE TABLE IF NOT EXISTS api_keys (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id      INTEGER REFERENCES projects(id) ON DELETE CASCADE,
    key_type        TEXT    NOT NULL CHECK (key_type IN ('public', 'admin', 'mcp')),
    name            TEXT    NOT NULL,
    key_prefix      TEXT    NOT NULL,
    key_last4       TEXT    NOT NULL,
    key_hash        BLOB    NOT NULL UNIQUE,
    created_at_ms   INTEGER NOT NULL,
    last_used_at_ms INTEGER,
    revoked_at_ms   INTEGER,
    CHECK ((key_type = 'public' AND project_id IS NOT NULL) OR key_type IN ('admin', 'mcp'))
);
CREATE INDEX IF NOT EXISTS idx_api_keys_project ON api_keys (project_id, key_type);

-- [SECRET] Blocked by M4 Datasette SQL Console set_authorizer
CREATE TABLE IF NOT EXISTS admin_users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    email         TEXT    NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT    NOT NULL,
    name          TEXT,
    role          TEXT    NOT NULL DEFAULT 'admin',
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

-- [SECRET] Blocked by M4 Datasette SQL Console set_authorizer
CREATE TABLE IF NOT EXISTS admin_sessions (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id         INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    token_hash      BLOB    NOT NULL UNIQUE,
    expires_at_ms   INTEGER NOT NULL,
    created_at_ms   INTEGER NOT NULL,
    last_seen_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_user ON admin_sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_exp  ON admin_sessions (expires_at_ms);

CREATE TABLE IF NOT EXISTS event_names (
    id            INTEGER PRIMARY KEY,
    project_id    INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name          TEXT    NOT NULL,
    first_seen_ms INTEGER NOT NULL,
    last_seen_ms  INTEGER NOT NULL,
    UNIQUE (project_id, name)
);
CREATE INDEX IF NOT EXISTS idx_event_names_proj_last
    ON event_names (project_id, last_seen_ms DESC);

CREATE TABLE IF NOT EXISTS persons (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id    INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    uuid          BLOB    NOT NULL,
    is_identified INTEGER NOT NULL DEFAULT 0 CHECK (is_identified IN (0, 1)),
    properties    TEXT    NOT NULL DEFAULT '{}',
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    UNIQUE (project_id, uuid),
    UNIQUE (project_id, id)
);
CREATE INDEX IF NOT EXISTS idx_persons_proj_updated
    ON persons (project_id, updated_at_ms DESC, id DESC);

-- Leading with `distinct_id` in the `WITHOUT ROWID` PK keeps `(project_id, distinct_id)` lookups
-- exact O(1) while preventing SQLite's pre-ANALYZE planner from picking a project-wide PK scan
-- `PRIMARY KEY (project_id=?)` over `idx_pdi_proj_person` during `ON DELETE CASCADE`!
CREATE TABLE IF NOT EXISTS person_distinct_ids (
    project_id    INTEGER NOT NULL,
    distinct_id   TEXT    NOT NULL,
    person_id     INTEGER NOT NULL,
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY (distinct_id, project_id),
    FOREIGN KEY (project_id, person_id) REFERENCES persons(project_id, id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_pdi_proj_person
    ON person_distinct_ids (project_id, person_id);

CREATE TABLE IF NOT EXISTS person_merges (
    project_id    INTEGER NOT NULL,
    old_person_id INTEGER NOT NULL,
    new_person_id INTEGER NOT NULL,
    merged_at_ms  INTEGER NOT NULL,
    PRIMARY KEY (project_id, old_person_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_person_merges_proj_new
    ON person_merges (project_id, new_person_id);

CREATE TABLE IF NOT EXISTS group_type_mappings (
    project_id       INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    group_type       TEXT    NOT NULL,
    group_type_index INTEGER NOT NULL CHECK (group_type_index BETWEEN 0 AND 4),
    name_singular    TEXT,
    name_plural      TEXT,
    created_at_ms    INTEGER NOT NULL,
    PRIMARY KEY (project_id, group_type),
    UNIQUE (project_id, group_type_index)
);

CREATE TABLE IF NOT EXISTS groups (
    id               INTEGER PRIMARY KEY,
    project_id       INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    group_type_index INTEGER NOT NULL CHECK (group_type_index BETWEEN 0 AND 4),
    group_key        TEXT    NOT NULL,
    properties       TEXT    NOT NULL DEFAULT '{}',
    created_at_ms    INTEGER NOT NULL,
    updated_at_ms    INTEGER NOT NULL,
    UNIQUE (project_id, group_type_index, group_key)
);
CREATE INDEX IF NOT EXISTS idx_groups_proj_type_updated
    ON groups (project_id, group_type_index, updated_at_ms DESC, id DESC);

CREATE TABLE IF NOT EXISTS hash_key_overrides (
    project_id       INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    person_id        INTEGER NOT NULL,
    feature_flag_key TEXT    NOT NULL,
    hash_key         TEXT    NOT NULL,
    created_at_ms    INTEGER NOT NULL,
    PRIMARY KEY (project_id, person_id, feature_flag_key),
    FOREIGN KEY (project_id, person_id) REFERENCES persons(project_id, id) ON DELETE CASCADE
) WITHOUT ROWID;

-- Partial unique index allows recreating a previously soft-deleted flag key.
CREATE TABLE IF NOT EXISTS feature_flags (
    id                           INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id                   INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    key                          TEXT    NOT NULL,
    name                         TEXT,
    active                       INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    deleted                      INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
    ensure_experience_continuity INTEGER NOT NULL DEFAULT 0 CHECK (ensure_experience_continuity IN (0, 1)),
    filters_json                 TEXT    NOT NULL DEFAULT '{}',
    created_at_ms                INTEGER NOT NULL,
    updated_at_ms                INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_feature_flags_proj_key_alive
    ON feature_flags (project_id, key) WHERE deleted = 0;
CREATE INDEX IF NOT EXISTS idx_feature_flags_proj_active
    ON feature_flags (project_id, deleted, active);

CREATE TABLE IF NOT EXISTS experiments (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id       INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name             TEXT    NOT NULL,
    description      TEXT,
    feature_flag_key TEXT    NOT NULL,
    metric_type      TEXT    NOT NULL DEFAULT 'conversion' CHECK (metric_type IN ('conversion', 'continuous')),
    goal_event       TEXT    NOT NULL,
    goal_property    TEXT,
    control_variant  TEXT    NOT NULL DEFAULT 'control',
    variants_json    TEXT    NOT NULL DEFAULT '[]',
    status           TEXT    NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'running', 'paused', 'completed')),
    alpha            REAL    NOT NULL DEFAULT 0.05,
    min_sample_size  INTEGER NOT NULL DEFAULT 100,
    start_at_ms      INTEGER,
    end_at_ms        INTEGER,
    created_at_ms    INTEGER NOT NULL,
    updated_at_ms    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_experiments_proj_status
    ON experiments (project_id, status);
CREATE INDEX IF NOT EXISTS idx_experiments_proj_flag
    ON experiments (project_id, feature_flag_key);

CREATE TABLE IF NOT EXISTS cohorts (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id          INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name                TEXT    NOT NULL,
    description         TEXT,
    is_static           INTEGER NOT NULL DEFAULT 0 CHECK (is_static IN (0, 1)),
    definition_json     TEXT    NOT NULL DEFAULT '{}',
    member_count        INTEGER NOT NULL DEFAULT 0,
    last_computed_at_ms INTEGER,
    created_at_ms       INTEGER NOT NULL,
    updated_at_ms       INTEGER NOT NULL,
    UNIQUE (project_id, id)
);
CREATE INDEX IF NOT EXISTS idx_cohorts_proj ON cohorts (project_id);

-- Leading with `(cohort_id, project_id, person_id)` keeps cohort-member seeks/deletes exact O(1)
-- (and pre-sorted by `person_id ASC`) while preventing SQLite's pre-ANALYZE planner from picking
-- a project-wide PK scan `PRIMARY KEY (project_id=?)` over `idx_cohort_members_person` on FK cascade!
CREATE TABLE IF NOT EXISTS cohort_memberships (
    project_id  INTEGER NOT NULL,
    cohort_id   INTEGER NOT NULL,
    person_id   INTEGER NOT NULL,
    added_at_ms INTEGER NOT NULL,
    PRIMARY KEY (cohort_id, project_id, person_id),
    FOREIGN KEY (project_id, cohort_id) REFERENCES cohorts(project_id, id) ON DELETE CASCADE,
    FOREIGN KEY (project_id, person_id) REFERENCES persons(project_id, id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_cohort_members_person
    ON cohort_memberships (project_id, person_id, cohort_id);

-- [SECRET] Blocked by M4 Datasette SQL Console set_authorizer
CREATE TABLE IF NOT EXISTS warehouse_sources (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id         INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name               TEXT    NOT NULL,
    host               TEXT    NOT NULL,
    port               INTEGER NOT NULL DEFAULT 5432,
    database_name      TEXT    NOT NULL,
    username           TEXT    NOT NULL,
    ssl_mode           TEXT    NOT NULL DEFAULT 'prefer',
    dsn_encrypted      BLOB    NOT NULL,
    schema_name        TEXT    NOT NULL DEFAULT 'public',
    tables_config_json TEXT    NOT NULL DEFAULT '[]',
    sync_interval_secs INTEGER NOT NULL DEFAULT 3600,
    enabled            INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    last_synced_at_ms  INTEGER,
    last_sync_status   TEXT,
    last_sync_error    TEXT,
    created_at_ms      INTEGER NOT NULL,
    updated_at_ms      INTEGER NOT NULL,
    UNIQUE (project_id, name)
);

CREATE TABLE IF NOT EXISTS warehouse_table_sync_state (
    source_id         INTEGER NOT NULL REFERENCES warehouse_sources(id) ON DELETE CASCADE,
    project_id        INTEGER NOT NULL,
    pg_schema         TEXT    NOT NULL,
    pg_table          TEXT    NOT NULL,
    sqlite_table      TEXT    NOT NULL,
    relation_type     TEXT    NOT NULL DEFAULT 'table',
    sync_mode         TEXT    NOT NULL DEFAULT 'full',
    cursor_column     TEXT,
    last_cursor_value TEXT,
    primary_key_json  TEXT    NOT NULL DEFAULT '[]',
    columns_json      TEXT    NOT NULL DEFAULT '[]',
    row_count         INTEGER NOT NULL DEFAULT 0,
    last_synced_at_ms INTEGER,
    last_status       TEXT,
    last_error        TEXT,
    PRIMARY KEY (source_id, pg_schema, pg_table)
);
CREATE INDEX IF NOT EXISTS idx_wh_table_state_proj
    ON warehouse_table_sync_state (project_id, sqlite_table);

CREATE TABLE IF NOT EXISTS warehouse_sync_runs (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    source_id           INTEGER NOT NULL REFERENCES warehouse_sources(id) ON DELETE CASCADE,
    project_id          INTEGER NOT NULL,
    table_name          TEXT    NOT NULL,
    target_sqlite_table TEXT    NOT NULL,
    sync_mode           TEXT    NOT NULL CHECK (sync_mode IN ('full', 'incremental')),
    status              TEXT    NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
    rows_synced         INTEGER NOT NULL DEFAULT 0,
    cursor_value        TEXT,
    error_message       TEXT,
    started_at_ms       INTEGER NOT NULL,
    finished_at_ms      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_wh_runs_source
    ON warehouse_sync_runs (source_id, started_at_ms DESC);

-- Permanent pre-aggregated daily rollups (NEVER pruned by 90d raw retention!)
CREATE TABLE IF NOT EXISTS daily_event_rollups (
    project_id    INTEGER NOT NULL,
    day           TEXT    NOT NULL,
    event_name_id INTEGER NOT NULL,
    event_count   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (project_id, day, event_name_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS daily_person_rollups (
    project_id INTEGER NOT NULL,
    day_epoch  INTEGER NOT NULL,
    person_id  INTEGER NOT NULL,
    PRIMARY KEY (project_id, day_epoch, person_id)
) WITHOUT ROWID;
-- Leading with `(person_id, project_id)` gives O(1) covering-index seeks during `$identify`
-- merges (appending PK column `day_epoch` automatically) while ensuring `overview.rs` /
-- `trends.rs` `WHERE project_id = ? AND day_epoch BETWEEN ? AND ?` stay strictly on the PK.
CREATE INDEX IF NOT EXISTS idx_daily_person_rollups_person_proj
    ON daily_person_rollups (person_id, project_id);

-- Compact 16,384-person (max 2 KiB) chunked bitmaps mirroring `daily_person_rollups` so
-- 30-day overview DAU/WAU/MAU and daily UniqueUsers trends read ~930 chunks (~1.9 MiB) in
-- ~2 ms instead of scanning ~1.4M individual `(day_epoch, person_id)` rows.
CREATE TABLE IF NOT EXISTS daily_person_bitmaps (
    project_id INTEGER NOT NULL,
    day_epoch  INTEGER NOT NULL,
    chunk_id   INTEGER NOT NULL,
    bitmap     BLOB    NOT NULL,
    PRIMARY KEY (project_id, day_epoch, chunk_id)
) WITHOUT ROWID;

-- Automatically populated by pure-SQLite triggers on ANY write to `daily_person_rollups`
-- (including raw SQL or external tools) and cleared atomically inside transactions that update
-- `daily_person_bitmaps`. Readers fall back to `daily_person_rollups` for any dirty day.
CREATE TABLE IF NOT EXISTS daily_person_bitmap_dirty (
    project_id INTEGER NOT NULL,
    day_epoch  INTEGER NOT NULL,
    PRIMARY KEY (project_id, day_epoch)
) WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS trg_dpr_ai AFTER INSERT ON daily_person_rollups
BEGIN
    INSERT OR IGNORE INTO daily_person_bitmap_dirty (project_id, day_epoch)
    VALUES (NEW.project_id, NEW.day_epoch);
END;

CREATE TRIGGER IF NOT EXISTS trg_dpr_ad AFTER DELETE ON daily_person_rollups
BEGIN
    INSERT OR IGNORE INTO daily_person_bitmap_dirty (project_id, day_epoch)
    VALUES (OLD.project_id, OLD.day_epoch);
END;

CREATE TRIGGER IF NOT EXISTS trg_dpr_au AFTER UPDATE ON daily_person_rollups
BEGIN
    INSERT OR IGNORE INTO daily_person_bitmap_dirty (project_id, day_epoch)
    VALUES (OLD.project_id, OLD.day_epoch);
    INSERT OR IGNORE INTO daily_person_bitmap_dirty (project_id, day_epoch)
    VALUES (NEW.project_id, NEW.day_epoch);
END;

CREATE TABLE IF NOT EXISTS daily_acquisition_rollups (
    project_id       INTEGER NOT NULL,
    day              TEXT    NOT NULL,
    utm_source       TEXT    NOT NULL DEFAULT '',
    utm_medium       TEXT    NOT NULL DEFAULT '',
    utm_campaign     TEXT    NOT NULL DEFAULT '',
    referring_domain TEXT    NOT NULL DEFAULT '',
    landing_path     TEXT    NOT NULL DEFAULT '',
    event_count      INTEGER NOT NULL DEFAULT 0,
    new_person_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (project_id, day, utm_source, utm_medium, utm_campaign, referring_domain, landing_path)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS daily_session_rollups (
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    day_epoch  INTEGER NOT NULL,
    session_id TEXT    NOT NULL,
    PRIMARY KEY (project_id, day_epoch, session_id)
) WITHOUT ROWID;

-- Permanent per-(project, event_name, person) earliest timestamp index (NEVER pruned by 90d retention!).
-- Leading BOTH the PK and `idx_pefs_proj_ename_ts` with `event_name_id` keeps `(project_id, event_name_id, ...)`
-- seeks exact O(log N) while preventing SQLite's pre-ANALYZE FK cascade planner from choosing a
-- project-wide scan (`project_id=?`) over `idx_pefs_person_proj` during `DELETE FROM persons`!
CREATE TABLE IF NOT EXISTS person_event_first_seen (
    project_id    INTEGER NOT NULL,
    event_name_id INTEGER NOT NULL REFERENCES event_names(id) ON DELETE CASCADE,
    person_id     INTEGER NOT NULL,
    first_ts_ms   INTEGER NOT NULL,
    PRIMARY KEY (event_name_id, project_id, person_id),
    FOREIGN KEY (project_id, person_id) REFERENCES persons(project_id, id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_pefs_proj_ename_ts
    ON person_event_first_seen (event_name_id, project_id, first_ts_ms);
CREATE INDEX IF NOT EXISTS idx_pefs_person_proj
    ON person_event_first_seen (person_id, project_id);

-- Compact `$feature_flag_called` exposure index in `core.db` (pruned in bounded batches alongside
-- `events.db` retention). Leading PK with `(feature_flag_key, project_id, ts_ms, seq, uuid)` keeps
-- experiment exposure range scans strictly clustered & pre-sorted in exact `EventOrderKey` order
-- while preventing pre-ANALYZE `DELETE FROM persons` from scanning `PRIMARY KEY (project_id=?)`!
CREATE TABLE IF NOT EXISTS flag_exposure_events (
    project_id       INTEGER NOT NULL,
    feature_flag_key TEXT    NOT NULL,
    ts_ms            INTEGER NOT NULL,
    seq              INTEGER NOT NULL,
    uuid             BLOB    NOT NULL,
    person_id        INTEGER NOT NULL,
    variant          TEXT    NOT NULL,
    PRIMARY KEY (feature_flag_key, project_id, ts_ms, seq, uuid),
    FOREIGN KEY (project_id, person_id) REFERENCES persons(project_id, id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_flag_exposure_events_person_proj
    ON flag_exposure_events (person_id, project_id);

-- M4-ready tables for Session Replay & Backups
CREATE TABLE IF NOT EXISTS replay_sessions (
    project_id        INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    session_id        BLOB    NOT NULL,
    person_id         INTEGER,
    distinct_id       TEXT,
    platform          INTEGER NOT NULL,
    capture_mode      INTEGER NOT NULL,
    start_ts_ms       INTEGER NOT NULL,
    end_ts_ms         INTEGER NOT NULL,
    duration_ms       INTEGER NOT NULL DEFAULT 0,
    chunk_count       INTEGER NOT NULL DEFAULT 0,
    total_bytes       INTEGER NOT NULL DEFAULT 0,
    viewport_w        INTEGER NOT NULL DEFAULT 0,
    viewport_h        INTEGER NOT NULL DEFAULT 0,
    has_full_snapshot INTEGER NOT NULL DEFAULT 0 CHECK (has_full_snapshot IN (0, 1)),
    expires_at_ms     INTEGER NOT NULL,
    PRIMARY KEY (project_id, session_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_replay_sessions_proj_start
    ON replay_sessions (project_id, start_ts_ms DESC);
CREATE INDEX IF NOT EXISTS idx_replay_sessions_expires
    ON replay_sessions (expires_at_ms);

CREATE TABLE IF NOT EXISTS replay_segments (
    project_id        INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    session_id        BLOB    NOT NULL,
    window_id         BLOB    NOT NULL,
    chunk_seq         INTEGER NOT NULL,
    object_key        TEXT    NOT NULL,
    byte_offset       INTEGER NOT NULL,
    byte_len          INTEGER NOT NULL,
    start_ts_ms       INTEGER NOT NULL,
    end_ts_ms         INTEGER NOT NULL,
    capture_mode      INTEGER NOT NULL,
    has_full_snapshot INTEGER NOT NULL DEFAULT 0 CHECK (has_full_snapshot IN (0, 1)),
    expires_at_ms     INTEGER NOT NULL,
    PRIMARY KEY (project_id, session_id, window_id, chunk_seq)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_replay_segments_expires
    ON replay_segments (expires_at_ms);

CREATE TABLE IF NOT EXISTS backups (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    backup_type    TEXT    NOT NULL CHECK (backup_type IN ('core', 'events')),
    object_key     TEXT    NOT NULL,
    size_bytes     INTEGER NOT NULL DEFAULT 0,
    status         TEXT    NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
    error_message  TEXT,
    started_at_ms  INTEGER NOT NULL,
    finished_at_ms INTEGER
);
"#;

const EVENTS_V1_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS events (
    id            INTEGER PRIMARY KEY,
    project_id    INTEGER NOT NULL,
    uuid          BLOB    NOT NULL,
    event_name_id INTEGER NOT NULL,
    person_id     INTEGER NOT NULL,
    ts_ms         INTEGER NOT NULL,
    seq           INTEGER NOT NULL DEFAULT 0,
    group_id_0    INTEGER,
    group_id_1    INTEGER,
    group_id_2    INTEGER,
    group_id_3    INTEGER,
    group_id_4    INTEGER,
    props_zstd    BLOB    NOT NULL
);

-- STRICTLY 2 COVERING INDEXES ON events:
CREATE INDEX IF NOT EXISTS idx_events_proj_type_ts
    ON events (project_id, event_name_id, ts_ms, person_id);

CREATE INDEX IF NOT EXISTS idx_events_proj_person_ts
    ON events (project_id, person_id, ts_ms DESC);

CREATE TABLE IF NOT EXISTS event_dedup (
    project_id INTEGER NOT NULL,
    uuid       BLOB    NOT NULL,
    PRIMARY KEY (project_id, uuid)
) WITHOUT ROWID;

CREATE VIEW IF NOT EXISTS events_raw_v AS
SELECT
    id,
    project_id,
    ratata_uuid(uuid) AS uuid,
    event_name_id,
    person_id,
    ts_ms,
    seq,
    group_id_0,
    group_id_1,
    group_id_2,
    group_id_3,
    group_id_4,
    ratata_json(props_zstd) AS properties
FROM events;
"#;

/// Applies idempotent migrations to `core.db`.
pub fn migrate_core(conn: &mut Connection) -> Result<(), StorageError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
            version       INTEGER PRIMARY KEY,
            name          TEXT    NOT NULL,
            applied_at_ms INTEGER NOT NULL
        );",
    )?;

    let current: i64 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
        [],
        |row| row.get(0),
    )?;

    if current < CORE_SCHEMA_VERSION {
        let tx = conn.transaction()?;
        tx.execute_batch(CORE_V1_DDL)?;
        let now_ms = Utc::now().timestamp_millis();
        tx.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at_ms) VALUES (?1, ?2, ?3)",
            rusqlite::params![CORE_SCHEMA_VERSION, "v1_initial_core_schema", now_ms],
        )?;
        tx.commit()?;
    } else {
        // Step A (BEFORE creating composite-FK child tables): Legacy v1 `persons` tables only had
        // `UNIQUE (project_id, uuid)` and lacked `UNIQUE (project_id, id)`. Create a non-partial
        // unique index ONLY on legacy v1 DBs so composite FKs `REFERENCES persons(project_id, id)`
        // work without adding any extra index on fresh DBs (which already have `sqlite_autoindex_persons_2`).
        if !has_unique_index_on(conn, "persons", &["project_id", "id"])? {
            conn.execute_batch(
                "CREATE UNIQUE INDEX IF NOT EXISTS idx_persons_proj_id
                     ON persons (project_id, id);",
            )?;
        }

        // Step B: Idempotently ensure pre-existing v1 core.db files have every index referenced by
        // `INDEXED BY` queries plus the `person_event_first_seen` and `flag_exposure_events` tables
        // without altering `CORE_SCHEMA_VERSION`.
        conn.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_pdi_proj_person
                 ON person_distinct_ids (project_id, person_id);
             CREATE INDEX IF NOT EXISTS idx_cohort_members_person
                 ON cohort_memberships (project_id, person_id, cohort_id);
             CREATE INDEX IF NOT EXISTS idx_person_merges_proj_new
                 ON person_merges (project_id, new_person_id);
             CREATE INDEX IF NOT EXISTS idx_daily_person_rollups_person_proj
                 ON daily_person_rollups (person_id, project_id);

             CREATE TABLE IF NOT EXISTS person_event_first_seen (
                 project_id    INTEGER NOT NULL,
                 event_name_id INTEGER NOT NULL REFERENCES event_names(id) ON DELETE CASCADE,
                 person_id     INTEGER NOT NULL,
                 first_ts_ms   INTEGER NOT NULL,
                 PRIMARY KEY (event_name_id, project_id, person_id),
                 FOREIGN KEY (project_id, person_id) REFERENCES persons(project_id, id) ON DELETE CASCADE
             ) WITHOUT ROWID;
             CREATE INDEX IF NOT EXISTS idx_pefs_proj_ename_ts
                 ON person_event_first_seen (event_name_id, project_id, first_ts_ms);
             CREATE INDEX IF NOT EXISTS idx_pefs_person_proj
                 ON person_event_first_seen (person_id, project_id);

             CREATE TABLE IF NOT EXISTS flag_exposure_events (
                 project_id       INTEGER NOT NULL,
                 feature_flag_key TEXT    NOT NULL,
                 ts_ms            INTEGER NOT NULL,
                 seq              INTEGER NOT NULL,
                 uuid             BLOB    NOT NULL,
                 person_id        INTEGER NOT NULL,
                 variant          TEXT    NOT NULL,
                 PRIMARY KEY (feature_flag_key, project_id, ts_ms, seq, uuid),
                 FOREIGN KEY (project_id, person_id) REFERENCES persons(project_id, id) ON DELETE CASCADE
             ) WITHOUT ROWID;
             CREATE INDEX IF NOT EXISTS idx_flag_exposure_events_person_proj
                 ON flag_exposure_events (person_id, project_id);

             CREATE TABLE IF NOT EXISTS daily_person_bitmaps (
                 project_id INTEGER NOT NULL,
                 day_epoch  INTEGER NOT NULL,
                 chunk_id   INTEGER NOT NULL,
                 bitmap     BLOB    NOT NULL,
                 PRIMARY KEY (project_id, day_epoch, chunk_id)
             ) WITHOUT ROWID;

             CREATE TABLE IF NOT EXISTS daily_person_bitmap_dirty (
                 project_id INTEGER NOT NULL,
                 day_epoch  INTEGER NOT NULL,
                 PRIMARY KEY (project_id, day_epoch)
             ) WITHOUT ROWID;

             CREATE TRIGGER IF NOT EXISTS trg_dpr_ai AFTER INSERT ON daily_person_rollups
             BEGIN
                 INSERT OR IGNORE INTO daily_person_bitmap_dirty (project_id, day_epoch)
                 VALUES (NEW.project_id, NEW.day_epoch);
             END;

             CREATE TRIGGER IF NOT EXISTS trg_dpr_ad AFTER DELETE ON daily_person_rollups
             BEGIN
                 INSERT OR IGNORE INTO daily_person_bitmap_dirty (project_id, day_epoch)
                 VALUES (OLD.project_id, OLD.day_epoch);
             END;

             CREATE TABLE IF NOT EXISTS daily_session_rollups (
                 project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                 day_epoch  INTEGER NOT NULL,
                 session_id TEXT    NOT NULL,
                 PRIMARY KEY (project_id, day_epoch, session_id)
             ) WITHOUT ROWID;

             CREATE TRIGGER IF NOT EXISTS trg_dpr_au AFTER UPDATE ON daily_person_rollups
             BEGIN
                 INSERT OR IGNORE INTO daily_person_bitmap_dirty (project_id, day_epoch)
                 VALUES (OLD.project_id, OLD.day_epoch);
                 INSERT OR IGNORE INTO daily_person_bitmap_dirty (project_id, day_epoch)
                 VALUES (NEW.project_id, NEW.day_epoch);
             END;",
        )?;

        // Step C: For legacy v1 core.db files still using single-column `REFERENCES persons(id)` /
        // `REFERENCES cohorts(id)` foreign keys (rather than composite `(project_id, id)` FKs),
        // idempotently create narrow fallback indexes so `ON DELETE CASCADE` never falls back to
        // full-table `SCAN`s. Fresh databases with composite 2-column FKs already satisfy cascades
        // via their existing `(project_id, ...)` indexes and MUST NOT create these extra indexes.
        let legacy_fk_fallbacks: [(&str, &str, &str, &str); 4] = [
            (
                "person_distinct_ids",
                "persons",
                "person_id",
                "CREATE INDEX IF NOT EXISTS idx_pdi_person ON person_distinct_ids (person_id);",
            ),
            (
                "hash_key_overrides",
                "persons",
                "person_id",
                "CREATE INDEX IF NOT EXISTS idx_hko_person ON hash_key_overrides (person_id);",
            ),
            (
                "cohort_memberships",
                "persons",
                "person_id",
                "CREATE INDEX IF NOT EXISTS idx_cm_person ON cohort_memberships (person_id);",
            ),
            (
                "cohort_memberships",
                "cohorts",
                "cohort_id",
                "CREATE INDEX IF NOT EXISTS idx_cm_cohort ON cohort_memberships (cohort_id);",
            ),
        ];
        for (child_table, parent_table, from_col, create_idx_sql) in legacy_fk_fallbacks {
            if has_single_column_fk(conn, child_table, parent_table, from_col)? {
                conn.execute_batch(create_idx_sql)?;
            }
        }
    }

    migrate_v4_m4_replay_if_needed(conn)?;
    if current < CORE_DASHBOARD_VERSION {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS dashboard_reports (
                project_id  INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                id          TEXT NOT NULL,
                title       TEXT NOT NULL,
                kind        TEXT NOT NULL CHECK (kind IN ('insights', 'funnel', 'retention')),
                settings    TEXT NOT NULL CHECK (json_valid(settings)),
                updated_at  TEXT NOT NULL,
                PRIMARY KEY (project_id, id)
             );
             CREATE TABLE IF NOT EXISTS dashboard_boards (
                project_id  INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                id          TEXT NOT NULL,
                name        TEXT NOT NULL COLLATE NOCASE,
                color       TEXT NOT NULL,
                date_range  TEXT CHECK (date_range IS NULL OR json_valid(date_range)),
                PRIMARY KEY (project_id, id),
                UNIQUE (project_id, name)
             );
             CREATE TABLE IF NOT EXISTS dashboard_board_items (
                project_id  INTEGER NOT NULL,
                board_id    TEXT NOT NULL,
                report_id   TEXT NOT NULL,
                position    INTEGER NOT NULL,
                wide        INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (project_id, board_id, report_id),
                FOREIGN KEY (project_id, board_id)
                    REFERENCES dashboard_boards(project_id, id) ON DELETE CASCADE,
                FOREIGN KEY (project_id, report_id)
                    REFERENCES dashboard_reports(project_id, id) ON DELETE CASCADE
             ) WITHOUT ROWID;
             CREATE INDEX IF NOT EXISTS idx_dashboard_items_report
                ON dashboard_board_items (project_id, report_id);",
        )?;
        tx.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at_ms)
             VALUES (?1, 'v5_dashboard_reports_and_boards', ?2)",
            params![CORE_DASHBOARD_VERSION, Utc::now().timestamp_millis()],
        )?;
        tx.commit()?;
    }

    Ok(())
}

/// Idempotent M4 `core.db` schema migration (`version = 4`):
/// - Ensures `replay_sessions`, `replay_segments`, and `backups` exist (for pre-M2 legacy v1 DBs).
/// - Adds partial index `idx_replay_segments_staging` covering only `staging:*` segments.
/// - Adds `session_persons` (`WITHOUT ROWID`) + `idx_session_persons_updated` for O(log N)
///   replay-to-event correlation across `$identify` merges.
fn migrate_v4_m4_replay_if_needed(conn: &mut Connection) -> Result<(), StorageError> {
    let already_done = conn
        .query_row(
            "SELECT 1 FROM schema_migrations WHERE version = ?1",
            [CORE_M4_REPLAY_VERSION],
            |r| r.get::<_, i64>(0),
        )
        .optional()?
        .is_some();
    if already_done {
        return Ok(());
    }

    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let already_done_tx = tx
        .query_row(
            "SELECT 1 FROM schema_migrations WHERE version = ?1",
            [CORE_M4_REPLAY_VERSION],
            |r| r.get::<_, i64>(0),
        )
        .optional()?
        .is_some();
    if already_done_tx {
        tx.commit()?;
        return Ok(());
    }

    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS replay_sessions (
             project_id        INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
             session_id        BLOB    NOT NULL,
             person_id         INTEGER,
             distinct_id       TEXT,
             platform          INTEGER NOT NULL,
             capture_mode      INTEGER NOT NULL,
             start_ts_ms       INTEGER NOT NULL,
             end_ts_ms         INTEGER NOT NULL,
             duration_ms       INTEGER NOT NULL DEFAULT 0,
             chunk_count       INTEGER NOT NULL DEFAULT 0,
             total_bytes       INTEGER NOT NULL DEFAULT 0,
             viewport_w        INTEGER NOT NULL DEFAULT 0,
             viewport_h        INTEGER NOT NULL DEFAULT 0,
             has_full_snapshot INTEGER NOT NULL DEFAULT 0 CHECK (has_full_snapshot IN (0, 1)),
             expires_at_ms     INTEGER NOT NULL,
             PRIMARY KEY (project_id, session_id)
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS idx_replay_sessions_proj_start
             ON replay_sessions (project_id, start_ts_ms DESC);
         CREATE INDEX IF NOT EXISTS idx_replay_sessions_expires
             ON replay_sessions (expires_at_ms);

         CREATE TABLE IF NOT EXISTS replay_segments (
             project_id        INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
             session_id        BLOB    NOT NULL,
             window_id         BLOB    NOT NULL,
             chunk_seq         INTEGER NOT NULL,
             object_key        TEXT    NOT NULL,
             byte_offset       INTEGER NOT NULL,
             byte_len          INTEGER NOT NULL,
             start_ts_ms       INTEGER NOT NULL,
             end_ts_ms         INTEGER NOT NULL,
             capture_mode      INTEGER NOT NULL,
             has_full_snapshot INTEGER NOT NULL DEFAULT 0 CHECK (has_full_snapshot IN (0, 1)),
             expires_at_ms     INTEGER NOT NULL,
             PRIMARY KEY (project_id, session_id, window_id, chunk_seq)
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS idx_replay_segments_expires
             ON replay_segments (expires_at_ms);
         CREATE INDEX IF NOT EXISTS idx_replay_segments_staging
             ON replay_segments (project_id, start_ts_ms ASC)
             WHERE object_key LIKE 'staging:%';

         CREATE TABLE IF NOT EXISTS backups (
             id             INTEGER PRIMARY KEY AUTOINCREMENT,
             backup_type    TEXT    NOT NULL CHECK (backup_type IN ('core', 'events')),
             object_key     TEXT    NOT NULL,
             size_bytes     INTEGER NOT NULL DEFAULT 0,
             status         TEXT    NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
             error_message  TEXT,
             started_at_ms  INTEGER NOT NULL,
             finished_at_ms INTEGER
         );

         CREATE TABLE IF NOT EXISTS session_persons (
             project_id    INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
             session_id    TEXT    NOT NULL,
             person_id     INTEGER NOT NULL,
             distinct_id   TEXT    NOT NULL,
             updated_at_ms INTEGER NOT NULL,
             PRIMARY KEY (project_id, session_id, person_id)
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS idx_session_persons_updated
             ON session_persons (updated_at_ms);",
    )?;

    let now_ms = Utc::now().timestamp_millis();
    tx.execute(
        "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at_ms)
         VALUES (?1, 'v4_m4_replay_staging_and_session_persons', ?2)",
        params![CORE_M4_REPLAY_VERSION, now_ms],
    )?;
    tx.commit()?;
    Ok(())
}

/// Crash-safe, one-time backfill of `person_event_first_seen` and `flag_exposure_events` from
/// `events.db` for pre-existing v1 databases opened via `Storage::open`.
///
/// Commits the backfill and `schema_migrations` version `2` atomically inside a single
/// `BEGIN IMMEDIATE` transaction so crashes mid-backfill roll back cleanly and retry on next open,
/// while already-initialized databases short-circuit in O(1).
pub(crate) fn backfill_perf_tables_if_needed(
    core_conn: &mut Connection,
    events_conn: &Connection,
    codec: &mut PropsCodec,
) -> Result<(), StorageError> {
    backfill_v2_pefs_and_exposures_if_needed(core_conn, events_conn, codec)?;
    backfill_v3_daily_person_bitmaps_if_needed(core_conn)?;
    Ok(())
}

fn backfill_v2_pefs_and_exposures_if_needed(
    core_conn: &mut Connection,
    events_conn: &Connection,
    codec: &mut PropsCodec,
) -> Result<(), StorageError> {
    let already_done = core_conn
        .query_row(
            "SELECT 1 FROM schema_migrations WHERE version = ?1",
            [CORE_PERF_BACKFILL_VERSION],
            |r| r.get::<_, i64>(0),
        )
        .optional()?
        .is_some();
    if already_done {
        return Ok(());
    }

    let has_events = events_conn
        .query_row("SELECT 1 FROM events LIMIT 1", [], |r| r.get::<_, i64>(0))
        .optional()?
        .is_some();

    let tx = core_conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let already_done_tx = tx
        .query_row(
            "SELECT 1 FROM schema_migrations WHERE version = ?1",
            [CORE_PERF_BACKFILL_VERSION],
            |r| r.get::<_, i64>(0),
        )
        .optional()?
        .is_some();
    if already_done_tx {
        tx.commit()?;
        return Ok(());
    }

    if has_events {
        let event_names: Vec<(i64, ProjectId, String)> = {
            let mut stmt = tx.prepare(
                "SELECT id, project_id, name FROM event_names ORDER BY project_id ASC, id ASC",
            )?;
            let rows = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };

        let mut resolvers: HashMap<ProjectId, PersonMergeResolver> = HashMap::new();
        let mut person_exists_stmt =
            tx.prepare("SELECT 1 FROM persons WHERE project_id = ?1 AND id = ?2")?;
        let mut pefs_ins_stmt = tx.prepare(
            "INSERT INTO person_event_first_seen (project_id, event_name_id, person_id, first_ts_ms)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(event_name_id, project_id, person_id)
             DO UPDATE SET first_ts_ms = MIN(first_ts_ms, excluded.first_ts_ms)
             WHERE excluded.first_ts_ms < first_ts_ms",
        )?;
        let mut fee_ins_stmt = tx.prepare(
            "INSERT OR IGNORE INTO flag_exposure_events (
                 project_id, feature_flag_key, ts_ms, seq, uuid, person_id, variant
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        )?;

        let mut pefs_src_stmt = events_conn.prepare(
            "SELECT person_id, MIN(ts_ms)
             FROM events INDEXED BY idx_events_proj_type_ts
             WHERE project_id = ?1 AND event_name_id = ?2
             GROUP BY person_id",
        )?;
        let mut fee_src_stmt = events_conn.prepare(
            "SELECT person_id, ts_ms, seq, uuid, props_zstd
             FROM events INDEXED BY idx_events_proj_type_ts
             WHERE project_id = ?1 AND event_name_id = ?2
             ORDER BY ts_ms ASC",
        )?;

        for (event_name_id, project_id, name) in event_names {
            let resolver = match resolvers.entry(project_id) {
                std::collections::hash_map::Entry::Occupied(o) => o.into_mut(),
                std::collections::hash_map::Entry::Vacant(v) => {
                    v.insert(PersonMergeResolver::new(&tx, project_id)?)
                }
            };

            // 1. Backfill person_event_first_seen for this (project_id, event_name_id).
            {
                let mut rows = pefs_src_stmt.query(params![project_id, event_name_id])?;
                while let Some(r) = rows.next()? {
                    let raw_pid: PersonId = r.get(0)?;
                    let min_ts_ms: i64 = r.get(1)?;
                    let pid = resolver.resolve(&tx, raw_pid)?;
                    let exists = person_exists_stmt
                        .query_row(params![project_id, pid], |_| Ok(()))
                        .optional()?
                        .is_some();
                    if !exists {
                        continue;
                    }
                    pefs_ins_stmt.execute(params![project_id, event_name_id, pid, min_ts_ms])?;
                }
            }

            // 2. Backfill flag_exposure_events if this event name is `$feature_flag_called`.
            if name == "$feature_flag_called" {
                let mut rows = fee_src_stmt.query(params![project_id, event_name_id])?;
                while let Some(r) = rows.next()? {
                    let raw_pid: PersonId = r.get(0)?;
                    let ts_ms: i64 = r.get(1)?;
                    let seq_i64: i64 = r.get(2)?;
                    let uuid_blob: Vec<u8> = r.get(3)?;
                    let props_blob: Vec<u8> = r.get(4)?;
                    let Some((flag_key, variant)) =
                        extract_flag_exposure_from_zstd(codec, &props_blob)
                    else {
                        continue;
                    };
                    let pid = resolver.resolve(&tx, raw_pid)?;
                    let exists = person_exists_stmt
                        .query_row(params![project_id, pid], |_| Ok(()))
                        .optional()?
                        .is_some();
                    if !exists {
                        continue;
                    }
                    fee_ins_stmt.execute(params![
                        project_id,
                        flag_key.as_str(),
                        ts_ms,
                        seq_i64.max(0),
                        uuid_blob.as_slice(),
                        pid,
                        variant.as_str(),
                    ])?;
                }
            }
        }
    }

    let now_ms = Utc::now().timestamp_millis();
    tx.execute(
        "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at_ms)
         VALUES (?1, 'v2_perf_first_seen_and_flag_exposures', ?2)",
        params![CORE_PERF_BACKFILL_VERSION, now_ms],
    )?;
    tx.commit()?;

    Ok(())
}

/// Crash-safe, O(1)-RAM one-time backfill of `daily_person_bitmaps` from `daily_person_rollups`
/// for pre-existing databases opened via `Storage::open`.
///
/// Streams `daily_person_rollups` strictly in PK order `(project_id, day_epoch, person_id)`
/// (which is monotonic in `chunk_id = person_id.div_euclid(16_384)` across `i64::MIN..=i64::MAX`),
/// writes compact trimmed bitmap chunks, clears `daily_person_bitmap_dirty`, and records
/// `schema_migrations` version `3` atomically inside one `BEGIN IMMEDIATE` transaction.
fn backfill_v3_daily_person_bitmaps_if_needed(
    core_conn: &mut Connection,
) -> Result<(), StorageError> {
    let already_done = core_conn
        .query_row(
            "SELECT 1 FROM schema_migrations WHERE version = ?1",
            [CORE_BITMAP_BACKFILL_VERSION],
            |r| r.get::<_, i64>(0),
        )
        .optional()?
        .is_some();
    if already_done {
        return Ok(());
    }

    let tx = core_conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let already_done_tx = tx
        .query_row(
            "SELECT 1 FROM schema_migrations WHERE version = ?1",
            [CORE_BITMAP_BACKFILL_VERSION],
            |r| r.get::<_, i64>(0),
        )
        .optional()?
        .is_some();
    if already_done_tx {
        tx.commit()?;
        return Ok(());
    }

    tx.execute("DELETE FROM daily_person_bitmaps", [])?;

    {
        let mut sel = tx.prepare(
            "SELECT project_id, day_epoch, person_id
             FROM daily_person_rollups NOT INDEXED
             ORDER BY project_id ASC, day_epoch ASC, person_id ASC",
        )?;
        let mut ins = tx.prepare(
            "INSERT INTO daily_person_bitmaps (project_id, day_epoch, chunk_id, bitmap)
             VALUES (?1, ?2, ?3, ?4)",
        )?;

        let mut cur_key: Option<(ProjectId, i64, i64)> = None;
        let mut words = [0u64; BITMAP_CHUNK_WORDS];

        let mut rows = sel.query([])?;
        while let Some(r) = rows.next()? {
            let pid: ProjectId = r.get(0)?;
            let day_epoch: i64 = r.get(1)?;
            let person_id: PersonId = r.get(2)?;
            let (chunk_id, bit_idx) = bitmap_chunk_and_bit(person_id);
            let key = (pid, day_epoch, chunk_id);

            if cur_key != Some(key) {
                if let Some((prev_pid, prev_day, prev_chunk)) = cur_key {
                    if let Some(encoded) = encode_bitmap_words(&words) {
                        ins.execute(params![prev_pid, prev_day, prev_chunk, encoded.as_slice()])?;
                    }
                    words.fill(0);
                }
                cur_key = Some(key);
            }
            words[bit_idx >> 6] |= 1u64 << (bit_idx & 63);
        }

        if let Some((prev_pid, prev_day, prev_chunk)) = cur_key {
            if let Some(encoded) = encode_bitmap_words(&words) {
                ins.execute(params![prev_pid, prev_day, prev_chunk, encoded.as_slice()])?;
            }
        }
    }

    tx.execute("DELETE FROM daily_person_bitmap_dirty", [])?;
    let now_ms = Utc::now().timestamp_millis();
    tx.execute(
        "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at_ms)
         VALUES (?1, 'v3_perf_daily_person_bitmaps', ?2)",
        params![CORE_BITMAP_BACKFILL_VERSION, now_ms],
    )?;
    tx.commit()?;

    Ok(())
}

/// Returns `true` iff `table` has a non-partial `UNIQUE` index whose columns match
/// `expected_cols` in exact order (case-insensitive).
fn has_unique_index_on(
    conn: &Connection,
    table: &str,
    expected_cols: &[&str],
) -> Result<bool, StorageError> {
    let mut list_stmt = conn.prepare(&format!("PRAGMA index_list({table})"))?;
    let mut unique_names: Vec<String> = Vec::new();
    let mut rows = list_stmt.query([])?;
    while let Some(row) = rows.next()? {
        let name: String = row.get(1)?;
        let is_unique: i64 = row.get(2)?;
        let is_partial: i64 = row.get(4)?;
        if is_unique == 1 && is_partial == 0 {
            unique_names.push(name);
        }
    }

    for idx_name in unique_names {
        let escaped = idx_name.replace('"', "\"\"");
        let mut info_stmt = conn.prepare(&format!("PRAGMA index_info(\"{escaped}\")"))?;
        let mut cols: Vec<(i64, String)> = Vec::new();
        let mut info_rows = info_stmt.query([])?;
        let mut has_expr_col = false;
        while let Some(r) = info_rows.next()? {
            let seqno: i64 = r.get(0)?;
            let col_name: Option<String> = r.get(2)?;
            match col_name {
                Some(c) => cols.push((seqno, c)),
                None => {
                    has_expr_col = true;
                    break;
                }
            }
        }
        if has_expr_col || cols.len() != expected_cols.len() {
            continue;
        }
        cols.sort_by_key(|(seqno, _)| *seqno);
        if cols
            .iter()
            .zip(expected_cols.iter())
            .all(|((_, actual), expected)| actual.eq_ignore_ascii_case(expected))
        {
            return Ok(true);
        }
    }

    Ok(false)
}

/// Returns `true` iff `child_table` declares any single-column foreign key on `from_col`
/// referencing `parent_table` (as opposed to a composite 2-column `(project_id, ...)` FK).
fn has_single_column_fk(
    conn: &Connection,
    child_table: &str,
    parent_table: &str,
    from_col: &str,
) -> Result<bool, StorageError> {
    let mut stmt = conn.prepare(&format!("PRAGMA foreign_key_list({child_table})"))?;
    let mut fk_cols: std::collections::HashMap<i64, Vec<String>> = std::collections::HashMap::new();
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let fk_id: i64 = row.get(0)?;
        let target_table: String = row.get(2)?;
        let col_from: String = row.get(3)?;
        if target_table.eq_ignore_ascii_case(parent_table) {
            fk_cols.entry(fk_id).or_default().push(col_from);
        }
    }
    Ok(fk_cols
        .values()
        .any(|cols| cols.len() == 1 && cols[0].eq_ignore_ascii_case(from_col)))
}

/// Applies idempotent migrations to `events.db`.
///
/// Caller MUST set `PRAGMA page_size = 4096; PRAGMA auto_vacuum = INCREMENTAL;` BEFORE invoking this.
pub fn migrate_events(conn: &mut Connection) -> Result<(), StorageError> {
    let current: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if current < EVENTS_SCHEMA_VERSION {
        let tx = conn.transaction()?;
        tx.execute_batch(EVENTS_V1_DDL)?;
        tx.commit()?;
        conn.execute_batch(&format!("PRAGMA user_version = {EVENTS_SCHEMA_VERSION};"))?;
    }
    Ok(())
}
