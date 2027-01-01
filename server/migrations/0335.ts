// @ts-nocheck - append-only migration for Family Location Sharing

export default {
  version: 335,
  description: 'Family location sharing: points, sharing rules, places, place state/events, ingest tokens, disabled by default',
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS location_points (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        latitude    REAL    NOT NULL,
        longitude   REAL    NOT NULL,
        accuracy    REAL,
        battery     INTEGER,
        source      TEXT    NOT NULL DEFAULT 'pwa' CHECK(source IN ('pwa', 'owntracks', 'homeassistant', 'manual')),
        recorded_at TEXT    NOT NULL,
        created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
      );
      CREATE INDEX IF NOT EXISTS idx_location_points_user_time
        ON location_points(user_id, recorded_at DESC);

      CREATE TABLE IF NOT EXISTS location_sharing_rules (
        subject_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        viewer_user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        mode            TEXT    NOT NULL DEFAULT 'never' CHECK(mode IN ('never', 'always', 'temporary', 'places_only')),
        expires_at      TEXT,
        updated_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
        updated_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        PRIMARY KEY (subject_user_id, viewer_user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_location_sharing_viewer
        ON location_sharing_rules(viewer_user_id);

      CREATE TABLE IF NOT EXISTS location_places (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        name             TEXT    NOT NULL,
        icon             TEXT    NOT NULL DEFAULT 'map-pin',
        color            TEXT    NOT NULL DEFAULT '#2563eb',
        latitude         REAL    NOT NULL,
        longitude        REAL    NOT NULL,
        radius_m         INTEGER NOT NULL DEFAULT 150 CHECK(radius_m >= 25 AND radius_m <= 5000),
        notify_on_arrive INTEGER NOT NULL DEFAULT 1 CHECK(notify_on_arrive IN (0, 1)),
        notify_on_leave  INTEGER NOT NULL DEFAULT 1 CHECK(notify_on_leave IN (0, 1)),
        created_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        updated_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
      );

      CREATE TABLE IF NOT EXISTS location_place_state (
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        place_id   INTEGER NOT NULL REFERENCES location_places(id) ON DELETE CASCADE,
        inside     INTEGER NOT NULL DEFAULT 0 CHECK(inside IN (0, 1)),
        changed_at TEXT    NOT NULL,
        PRIMARY KEY (user_id, place_id)
      );

      CREATE TABLE IF NOT EXISTS location_place_events (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        place_id    INTEGER NOT NULL REFERENCES location_places(id) ON DELETE CASCADE,
        event_type  TEXT    NOT NULL CHECK(event_type IN ('arrive', 'leave')),
        occurred_at TEXT    NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_location_place_events_time
        ON location_place_events(occurred_at DESC);

      CREATE TABLE IF NOT EXISTS location_ingest_tokens (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        label        TEXT    NOT NULL DEFAULT 'OwnTracks',
        token_hash   TEXT    NOT NULL UNIQUE,
        token_prefix TEXT    NOT NULL,
        last_used_at TEXT,
        created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
      );
      CREATE INDEX IF NOT EXISTS idx_location_ingest_tokens_user
        ON location_ingest_tokens(user_id);
    `);

    // Ship the Location module disabled by default so households opt in explicitly.
    const row = db.prepare("SELECT value FROM sync_config WHERE key = 'disabled_modules'").get();
    let disabled = [];
    if (row?.value) {
      try {
        const parsed = JSON.parse(row.value);
        if (Array.isArray(parsed)) disabled = parsed.filter((m) => typeof m === 'string');
      } catch { /* replace unreadable value */ }
    }
    if (!disabled.includes('location')) {
      disabled.push('location');
      db.prepare(`
        INSERT INTO sync_config (key, value) VALUES ('disabled_modules', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value,
                                       updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
      `).run(JSON.stringify(disabled));
    }
  },
};
