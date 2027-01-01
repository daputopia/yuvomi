export default {
  version: 337,
  description: 'photo albums: shared family albums, media items, favorites, comments, and reactions',
  up(db: import('../authorize/index.ts').Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS photo_albums (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        cover_photo_id INTEGER DEFAULT NULL,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
      );

      CREATE TABLE IF NOT EXISTS photo_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        album_id INTEGER NOT NULL REFERENCES photo_albums(id) ON DELETE CASCADE,
        uploader_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        media_type TEXT NOT NULL CHECK(media_type IN ('image', 'video')),
        mime_type TEXT NOT NULL,
        original_filename TEXT NOT NULL DEFAULT '',
        storage_key TEXT NOT NULL,
        thumb_key TEXT DEFAULT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        thumb_bytes INTEGER NOT NULL DEFAULT 0,
        width INTEGER DEFAULT NULL,
        height INTEGER DEFAULT NULL,
        duration_sec REAL DEFAULT NULL,
        caption TEXT NOT NULL DEFAULT '',
        taken_at TEXT DEFAULT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
      );

      CREATE TABLE IF NOT EXISTS photo_favorites (
        photo_id INTEGER NOT NULL REFERENCES photo_items(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        PRIMARY KEY (photo_id, user_id)
      );

      CREATE TABLE IF NOT EXISTS photo_comments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        photo_id INTEGER NOT NULL REFERENCES photo_items(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
      );

      CREATE TABLE IF NOT EXISTS photo_reactions (
        photo_id INTEGER NOT NULL REFERENCES photo_items(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        emoji TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        PRIMARY KEY (photo_id, user_id, emoji)
      );

      CREATE INDEX IF NOT EXISTS idx_photo_items_album_created ON photo_items(album_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_photo_items_created ON photo_items(created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_photo_items_uploader ON photo_items(uploader_id);
      CREATE INDEX IF NOT EXISTS idx_photo_comments_photo ON photo_comments(photo_id, created_at ASC, id ASC);
      CREATE INDEX IF NOT EXISTS idx_photo_favorites_user ON photo_favorites(user_id, created_at DESC);
    `);
  },
};
