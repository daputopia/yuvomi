export default {
  version: 335,
  description: 'Family chat: conversations, participants, messages, attachments and reactions',
  up: `
    CREATE TABLE chat_conversations (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      kind            TEXT    NOT NULL CHECK(kind IN ('family', 'direct', 'group')),
      title           TEXT,
      direct_key      TEXT    UNIQUE,
      created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      last_message_at TEXT
    );

    CREATE TABLE chat_participants (
      conversation_id      INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
      user_id              INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role                 TEXT    NOT NULL DEFAULT 'member' CHECK(role IN ('member', 'owner')),
      joined_at            TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      last_read_message_id INTEGER,
      last_read_at         TEXT,
      PRIMARY KEY (conversation_id, user_id)
    );

    CREATE TABLE chat_messages (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id     INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
      sender_id           INTEGER REFERENCES users(id) ON DELETE SET NULL,
      body                TEXT    NOT NULL DEFAULT '',
      reply_to_message_id INTEGER REFERENCES chat_messages(id) ON DELETE SET NULL,
      edited_at           TEXT,
      deleted_at          TEXT,
      deleted_by          INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at          TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE chat_attachments (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id      INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
      conversation_id INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
      storage_key     TEXT    NOT NULL UNIQUE,
      file_name       TEXT    NOT NULL,
      mime_type       TEXT    NOT NULL,
      size_bytes      INTEGER NOT NULL,
      width           INTEGER,
      height          INTEGER,
      created_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE chat_message_reactions (
      message_id INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      emoji      TEXT    NOT NULL,
      created_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      PRIMARY KEY (message_id, user_id, emoji)
    );

    CREATE INDEX idx_chat_conversations_kind ON chat_conversations(kind);
    CREATE INDEX idx_chat_conversations_last_msg ON chat_conversations(last_message_at DESC, id DESC);
    CREATE INDEX idx_chat_participants_user ON chat_participants(user_id, conversation_id);
    CREATE INDEX idx_chat_messages_conv_id ON chat_messages(conversation_id, id DESC);
    CREATE INDEX idx_chat_attachments_message ON chat_attachments(message_id);
    CREATE INDEX idx_chat_reactions_message ON chat_message_reactions(message_id);
  `,
};
