/**
 * Module: Family Chat Service
 * Purpose: Database queries and domain logic for FamilyWall-style household
 *          messaging: shared Family room, 1:1 direct messages, small-group
 *          conversations, replies/quotes, emoji reactions, photo attachments,
 *          read receipts, unread counts, and message edit/delete.
 * Dependencies: server/db/tx.ts, server/services/household-members.js,
 *               server/services/person-avatar.js, server/services/chat-media.ts
 */
import { withTx, type TxDatabase } from '../db/tx.ts';
import { sqlInList } from '../utils/sql-in-list.ts';
import { householdMemberSql, memberOrderSql } from './household-members.js';
import { personAvatarUrlSql } from './person-avatar.js';
import {
  ChatMediaError,
  MAX_CHAT_ATTACHMENTS_PER_MESSAGE,
  deleteChatImage,
  saveChatImageFromDataUrl,
} from './chat-media.ts';

const MAX_MESSAGE_BODY_LENGTH = 4000;
const MAX_GROUP_TITLE_LENGTH = 80;
const MAX_EMOJI_LENGTH = 16;
const DEFAULT_MESSAGE_LIMIT = 50;
const MAX_MESSAGE_LIMIT = 100;

export class ChatServiceError extends Error {
  status: number;
  reason: string;
  constructor(status: number, reason: string, message: string) {
    super(message);
    this.name = 'ChatServiceError';
    this.status = status;
    this.reason = reason;
  }
}

type DbLike = TxDatabase & {
  prepare(sql: string): {
    all(...params: unknown[]): any[];
    get(...params: unknown[]): any;
    run(...params: unknown[]): { changes: number | bigint; lastInsertRowid?: number | bigint };
  };
};

type ChatMember = {
  id: number;
  username: string;
  display_name: string;
  avatar_color: string;
  avatar_url: string | null;
  role: string;
  family_role: string;
};

type ChatAttachmentInput = {
  file_name?: string;
  data_url: string;
};

export function listHouseholdChatMembers(database: DbLike): ChatMember[] {
  return database.prepare(`
    SELECT u.id,
           u.username,
           u.display_name,
           u.avatar_color,
           ${personAvatarUrlSql('u')} AS avatar_url,
           u.role,
           u.family_role
    FROM users u
    WHERE ${householdMemberSql('u')}
    ORDER BY ${memberOrderSql('u')}
  `).all();
}

function getActiveMemberIds(database: DbLike): number[] {
  return database.prepare(`
    SELECT u.id
    FROM users u
    WHERE ${householdMemberSql('u')}
    ORDER BY ${memberOrderSql('u')}
  `).all().map((row) => Number(row.id));
}

/**
 * Ensures the household-wide "Family" conversation exists and every active
 * household member is a participant in it. Safe to call repeatedly.
 */
function ensureFamilyConversation(database: DbLike, actorId: number): number {
  return withTx(database, () => {
    let existing = database.prepare(
      "SELECT id FROM chat_conversations WHERE kind = 'family' ORDER BY id ASC LIMIT 1",
    ).get() as { id: number } | undefined;

    if (!existing) {
      const info = database.prepare(`
        INSERT INTO chat_conversations (kind, title, created_by)
        VALUES ('family', 'Family', ?)
      `).run(actorId || null);
      existing = { id: Number(info.lastInsertRowid) };
    }

    const memberIds = getActiveMemberIds(database);
    const insertParticipant = database.prepare(`
      INSERT OR IGNORE INTO chat_participants (conversation_id, user_id, role)
      VALUES (?, ?, 'member')
    `);
    for (const uid of memberIds) {
      insertParticipant.run(existing.id, uid);
    }
    return existing.id;
  });
}

export function getParticipantIds(database: DbLike, conversationId: number): number[] {
  return database.prepare(
    'SELECT user_id FROM chat_participants WHERE conversation_id = ? ORDER BY user_id ASC',
  ).all(conversationId).map((row) => Number(row.user_id));
}

function requireParticipant(database: DbLike, conversationId: number, userId: number): {
  conversation_id: number;
  user_id: number;
  role: string;
  kind: string;
  title: string | null;
} {
  const row = database.prepare(`
    SELECT p.conversation_id, p.user_id, p.role, c.kind, c.title
    FROM chat_participants p
    JOIN chat_conversations c ON c.id = p.conversation_id
    WHERE p.conversation_id = ? AND p.user_id = ?
  `).get(conversationId, userId);
  if (!row) {
    throw new ChatServiceError(404, 'conversation_not_found', 'Conversation not found');
  }
  return row;
}

export function getUnreadCountForUser(database: DbLike, userId: number): number {
  const row = database.prepare(`
    SELECT COUNT(*) AS cnt
    FROM chat_messages m
    JOIN chat_participants p
      ON p.conversation_id = m.conversation_id
     AND p.user_id = ?
    WHERE m.deleted_at IS NULL
      AND (m.sender_id IS NULL OR m.sender_id != ?)
      AND m.id > COALESCE(p.last_read_message_id, 0)
  `).get(userId, userId) as { cnt?: number } | undefined;
  return Number(row?.cnt ?? 0);
}

export function listConversationsForUser(database: DbLike, userId: number) {
  ensureFamilyConversation(database, userId);

  const conversations = database.prepare(`
    SELECT c.id,
           c.kind,
           c.title,
           c.created_by,
           c.created_at,
           c.updated_at,
           c.last_message_at,
           p.role AS my_role,
           p.last_read_message_id AS my_last_read_message_id,
           (
             SELECT COUNT(*)
             FROM chat_messages m
             WHERE m.conversation_id = c.id
               AND m.deleted_at IS NULL
               AND (m.sender_id IS NULL OR m.sender_id != ?)
               AND m.id > COALESCE(p.last_read_message_id, 0)
           ) AS unread_count
    FROM chat_conversations c
    JOIN chat_participants p ON p.conversation_id = c.id AND p.user_id = ?
    ORDER BY (CASE WHEN c.kind = 'family' THEN 0 ELSE 1 END) ASC,
             COALESCE(c.last_message_at, c.created_at) DESC,
             c.id DESC
  `).all(userId, userId);

  if (conversations.length === 0) return [];

  const convIds = conversations.map((c) => Number(c.id));
  const convList = sqlInList(convIds);

  const participantRows = database.prepare(`
    SELECT p.conversation_id,
           p.user_id,
           p.role,
           p.last_read_message_id,
           p.last_read_at,
           u.username,
           u.display_name,
           u.avatar_color,
           ${personAvatarUrlSql('u')} AS avatar_url,
           u.family_role,
           u.role AS user_role
    FROM chat_participants p
    JOIN users u ON u.id = p.user_id
    WHERE p.conversation_id IN (${convList.sql})
    ORDER BY ${memberOrderSql('u')}
  `).all(convList.param);

  const participantsByConv = new Map<number, any[]>();
  for (const row of participantRows) {
    const cid = Number(row.conversation_id);
    let list = participantsByConv.get(cid);
    if (!list) {
      list = [];
      participantsByConv.set(cid, list);
    }
    list.push({
      user_id: Number(row.user_id),
      role: row.role,
      username: row.username,
      display_name: row.display_name,
      avatar_color: row.avatar_color,
      avatar_url: row.avatar_url ?? null,
      family_role: row.family_role,
      user_role: row.user_role,
      last_read_message_id: row.last_read_message_id != null ? Number(row.last_read_message_id) : null,
      last_read_at: row.last_read_at ?? null,
    });
  }

  const lastMessageRows = database.prepare(`
    SELECT m.id,
           m.conversation_id,
           m.sender_id,
           u.display_name AS sender_name,
           m.body,
           m.deleted_at,
           m.created_at,
           EXISTS(SELECT 1 FROM chat_attachments a WHERE a.message_id = m.id) AS has_attachment
    FROM chat_messages m
    LEFT JOIN users u ON u.id = m.sender_id
    WHERE m.id IN (
      SELECT MAX(m2.id)
      FROM chat_messages m2
      WHERE m2.conversation_id IN (${convList.sql})
      GROUP BY m2.conversation_id
    )
  `).all(convList.param);

  const lastMessageByConv = new Map<number, any>();
  for (const row of lastMessageRows) {
    lastMessageByConv.set(Number(row.conversation_id), {
      id: Number(row.id),
      sender_id: row.sender_id != null ? Number(row.sender_id) : null,
      sender_name: row.sender_name ?? null,
      body: row.deleted_at ? '' : row.body,
      deleted_at: row.deleted_at ?? null,
      created_at: row.created_at,
      has_attachment: Number(row.has_attachment) === 1,
    });
  }

  return conversations.map((c) => {
    const cid = Number(c.id);
    const participants = participantsByConv.get(cid) ?? [];
    const peer = c.kind === 'direct'
      ? participants.find((p) => p.user_id !== Number(userId)) ?? participants[0] ?? null
      : null;
    return {
      id: cid,
      kind: c.kind,
      title: c.kind === 'direct' ? (peer?.display_name ?? null) : c.title,
      created_by: c.created_by != null ? Number(c.created_by) : null,
      created_at: c.created_at,
      updated_at: c.updated_at,
      last_message_at: c.last_message_at ?? null,
      my_role: c.my_role,
      my_last_read_message_id: c.my_last_read_message_id != null ? Number(c.my_last_read_message_id) : null,
      unread_count: Number(c.unread_count ?? 0),
      participants,
      last_message: lastMessageByConv.get(cid) ?? null,
    };
  });
}

export function createOrGetDirectConversation(database: DbLike, actorId: number, targetUserId: number) {
  const me = Number(actorId);
  const other = Number(targetUserId);
  if (!Number.isInteger(other) || other <= 0) {
    throw new ChatServiceError(400, 'invalid_member', 'A valid household member is required');
  }
  if (other === me) {
    throw new ChatServiceError(400, 'cannot_dm_self', 'Cannot start a direct chat with yourself');
  }
  const activeMembers = new Set(getActiveMemberIds(database));
  if (!activeMembers.has(other)) {
    throw new ChatServiceError(404, 'member_not_found', 'Household member not found');
  }

  const directKey = me < other ? `${me}:${other}` : `${other}:${me}`;

  const convId = withTx(database, () => {
    const existing = database.prepare(
      'SELECT id FROM chat_conversations WHERE direct_key = ?',
    ).get(directKey) as { id: number } | undefined;
    if (existing) {
      database.prepare(
        "INSERT OR IGNORE INTO chat_participants (conversation_id, user_id, role) VALUES (?, ?, 'member')",
      ).run(existing.id, me);
      database.prepare(
        "INSERT OR IGNORE INTO chat_participants (conversation_id, user_id, role) VALUES (?, ?, 'member')",
      ).run(existing.id, other);
      return Number(existing.id);
    }

    const info = database.prepare(`
      INSERT INTO chat_conversations (kind, title, direct_key, created_by)
      VALUES ('direct', NULL, ?, ?)
    `).run(directKey, me);
    const id = Number(info.lastInsertRowid);
    database.prepare(
      "INSERT INTO chat_participants (conversation_id, user_id, role) VALUES (?, ?, 'member')",
    ).run(id, me);
    database.prepare(
      "INSERT INTO chat_participants (conversation_id, user_id, role) VALUES (?, ?, 'member')",
    ).run(id, other);
    return id;
  });

  const all = listConversationsForUser(database, me);
  return all.find((c) => c.id === convId) ?? null;
}

export function createGroupConversation(
  database: DbLike,
  actorId: number,
  rawTitle: unknown,
  rawMemberIds: unknown,
) {
  const me = Number(actorId);
  const title = typeof rawTitle === 'string' ? rawTitle.trim() : '';
  if (!title || title.length > MAX_GROUP_TITLE_LENGTH) {
    throw new ChatServiceError(
      400,
      'invalid_title',
      `Group title must be between 1 and ${MAX_GROUP_TITLE_LENGTH} characters`,
    );
  }
  const activeMembers = new Set(getActiveMemberIds(database));
  const memberSet = new Set<number>([me]);
  if (Array.isArray(rawMemberIds)) {
    for (const raw of rawMemberIds) {
      const uid = Number(raw);
      if (Number.isInteger(uid) && activeMembers.has(uid)) {
        memberSet.add(uid);
      }
    }
  }
  if (memberSet.size < 2) {
    throw new ChatServiceError(400, 'too_few_members', 'Select at least one other household member');
  }

  const convId = withTx(database, () => {
    const info = database.prepare(`
      INSERT INTO chat_conversations (kind, title, created_by)
      VALUES ('group', ?, ?)
    `).run(title, me);
    const id = Number(info.lastInsertRowid);
    const stmt = database.prepare(
      'INSERT INTO chat_participants (conversation_id, user_id, role) VALUES (?, ?, ?)',
    );
    for (const uid of memberSet) {
      stmt.run(id, uid, uid === me ? 'owner' : 'member');
    }
    return id;
  });

  const all = listConversationsForUser(database, me);
  return all.find((c) => c.id === convId) ?? null;
}

export function updateGroupConversation(
  database: DbLike,
  actorId: number,
  isAdmin: boolean,
  conversationId: number,
  patch: { title?: unknown; add_member_ids?: unknown; remove_member_ids?: unknown },
) {
  const me = Number(actorId);
  const membership = requireParticipant(database, conversationId, me);
  if (membership.kind !== 'group') {
    throw new ChatServiceError(400, 'cannot_modify_conversation', 'Only group conversations can be edited');
  }
  if (!isAdmin && membership.role !== 'owner') {
    throw new ChatServiceError(403, 'forbidden', 'Only the group creator or an admin can edit this group');
  }

  const activeMembers = new Set(getActiveMemberIds(database));

  withTx(database, () => {
    if (patch.title !== undefined) {
      const title = typeof patch.title === 'string' ? patch.title.trim() : '';
      if (!title || title.length > MAX_GROUP_TITLE_LENGTH) {
        throw new ChatServiceError(
          400,
          'invalid_title',
          `Group title must be between 1 and ${MAX_GROUP_TITLE_LENGTH} characters`,
        );
      }
      database.prepare(`
        UPDATE chat_conversations
        SET title = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
        WHERE id = ?
      `).run(title, conversationId);
    }

    if (Array.isArray(patch.add_member_ids)) {
      const addStmt = database.prepare(
        "INSERT OR IGNORE INTO chat_participants (conversation_id, user_id, role) VALUES (?, ?, 'member')",
      );
      for (const raw of patch.add_member_ids) {
        const uid = Number(raw);
        if (Number.isInteger(uid) && activeMembers.has(uid)) {
          addStmt.run(conversationId, uid);
        }
      }
    }

    if (Array.isArray(patch.remove_member_ids)) {
      const delStmt = database.prepare(
        'DELETE FROM chat_participants WHERE conversation_id = ? AND user_id = ?',
      );
      for (const raw of patch.remove_member_ids) {
        const uid = Number(raw);
        if (Number.isInteger(uid) && uid !== me) {
          delStmt.run(conversationId, uid);
        }
      }
    }
  });

  const all = listConversationsForUser(database, me);
  return all.find((c) => c.id === conversationId) ?? null;
}

function hydrateMessages(
  database: DbLike,
  rows: any[],
  viewerId: number,
  viewerIsAdmin: boolean,
) {
  if (rows.length === 0) return [];
  const msgIds = rows.map((r) => Number(r.id));
  const msgList = sqlInList(msgIds);

  // Attachments
  const attRows = database.prepare(`
    SELECT id, message_id, file_name, mime_type, size_bytes, width, height, created_at
    FROM chat_attachments
    WHERE message_id IN (${msgList.sql})
    ORDER BY id ASC
  `).all(msgList.param);

  const attsByMsg = new Map<number, any[]>();
  for (const a of attRows) {
    const mid = Number(a.message_id);
    let list = attsByMsg.get(mid);
    if (!list) {
      list = [];
      attsByMsg.set(mid, list);
    }
    list.push({
      id: Number(a.id),
      file_name: a.file_name,
      mime_type: a.mime_type,
      size_bytes: Number(a.size_bytes),
      width: a.width ?? null,
      height: a.height ?? null,
      url: ['/api/v1/chat/attachments', a.id].join('/'),
    });
  }

  // Reactions
  const reactionRows = database.prepare(`
    SELECT r.message_id, r.emoji, r.user_id, u.display_name
    FROM chat_message_reactions r
    JOIN users u ON u.id = r.user_id
    WHERE r.message_id IN (${msgList.sql})
    ORDER BY r.created_at ASC
  `).all(msgList.param);

  const reactionsByMsg = new Map<number, Map<string, { emoji: string; count: number; reacted_by_me: boolean; user_names: string[] }>>();
  for (const r of reactionRows) {
    const mid = Number(r.message_id);
    let byEmoji = reactionsByMsg.get(mid);
    if (!byEmoji) {
      byEmoji = new Map();
      reactionsByMsg.set(mid, byEmoji);
    }
    let entry = byEmoji.get(r.emoji);
    if (!entry) {
      entry = { emoji: r.emoji, count: 0, reacted_by_me: false, user_names: [] };
      byEmoji.set(r.emoji, entry);
    }
    entry.count += 1;
    if (Number(r.user_id) === Number(viewerId)) entry.reacted_by_me = true;
    if (r.display_name) entry.user_names.push(r.display_name);
  }

  // Reply snippets
  const replyIds = [...new Set(
    rows
      .map((r) => (r.reply_to_message_id != null ? Number(r.reply_to_message_id) : null))
      .filter((id): id is number => id !== null),
  )];
  const repliesById = new Map<number, any>();
  if (replyIds.length > 0) {
    const replyList = sqlInList(replyIds);
    const replyRows = database.prepare(`
      SELECT m.id,
             m.sender_id,
             u.display_name AS sender_name,
             m.body,
             m.deleted_at,
             EXISTS(SELECT 1 FROM chat_attachments a WHERE a.message_id = m.id) AS has_attachment
      FROM chat_messages m
      LEFT JOIN users u ON u.id = m.sender_id
      WHERE m.id IN (${replyList.sql})
    `).all(replyList.param);
    for (const rr of replyRows) {
      repliesById.set(Number(rr.id), {
        id: Number(rr.id),
        sender_id: rr.sender_id != null ? Number(rr.sender_id) : null,
        sender_name: rr.sender_name ?? null,
        body: rr.deleted_at ? '' : String(rr.body || '').slice(0, 140),
        deleted_at: rr.deleted_at ?? null,
        has_attachment: Number(rr.has_attachment) === 1,
      });
    }
  }

  return rows.map((row) => {
    const mid = Number(row.id);
    const isDeleted = Boolean(row.deleted_at);
    const isMine = row.sender_id != null && Number(row.sender_id) === Number(viewerId);
    const replyId = row.reply_to_message_id != null ? Number(row.reply_to_message_id) : null;
    const reactionMap = reactionsByMsg.get(mid);
    return {
      id: mid,
      conversation_id: Number(row.conversation_id),
      sender_id: row.sender_id != null ? Number(row.sender_id) : null,
      sender_name: row.sender_name ?? null,
      sender_avatar_color: row.sender_avatar_color ?? '#007AFF',
      sender_avatar_url: row.sender_avatar_url ?? null,
      body: isDeleted ? '' : row.body,
      reply_to_message_id: replyId,
      reply_to: replyId != null ? (repliesById.get(replyId) ?? null) : null,
      attachments: isDeleted ? [] : (attsByMsg.get(mid) ?? []),
      reactions: isDeleted ? [] : (reactionMap ? [...reactionMap.values()] : []),
      edited_at: row.edited_at ?? null,
      deleted_at: row.deleted_at ?? null,
      deleted_by: row.deleted_by != null ? Number(row.deleted_by) : null,
      created_at: row.created_at,
      can_edit: !isDeleted && isMine,
      can_delete: !isDeleted && (isMine || viewerIsAdmin),
    };
  });
}

export function listMessages(
  database: DbLike,
  viewerId: number,
  viewerIsAdmin: boolean,
  conversationId: number,
  opts: { beforeId?: number | null; afterId?: number | null; limit?: number } = {},
) {
  requireParticipant(database, conversationId, viewerId);
  const limit = Math.min(Math.max(Number(opts.limit) || DEFAULT_MESSAGE_LIMIT, 1), MAX_MESSAGE_LIMIT);

  let rows: any[];
  if (opts.afterId != null && Number.isInteger(opts.afterId) && opts.afterId > 0) {
    rows = database.prepare(`
      SELECT m.*,
             u.display_name AS sender_name,
             u.avatar_color AS sender_avatar_color,
             ${personAvatarUrlSql('u')} AS sender_avatar_url
      FROM chat_messages m
      LEFT JOIN users u ON u.id = m.sender_id
      WHERE m.conversation_id = ? AND m.id > ?
      ORDER BY m.id ASC
      LIMIT ?
    `).all(conversationId, opts.afterId, limit);
  } else if (opts.beforeId != null && Number.isInteger(opts.beforeId) && opts.beforeId > 0) {
    rows = database.prepare(`
      SELECT m.*,
             u.display_name AS sender_name,
             u.avatar_color AS sender_avatar_color,
             ${personAvatarUrlSql('u')} AS sender_avatar_url
      FROM chat_messages m
      LEFT JOIN users u ON u.id = m.sender_id
      WHERE m.conversation_id = ? AND m.id < ?
      ORDER BY m.id DESC
      LIMIT ?
    `).all(conversationId, opts.beforeId, limit).reverse();
  } else {
    rows = database.prepare(`
      SELECT m.*,
             u.display_name AS sender_name,
             u.avatar_color AS sender_avatar_color,
             ${personAvatarUrlSql('u')} AS sender_avatar_url
      FROM chat_messages m
      LEFT JOIN users u ON u.id = m.sender_id
      WHERE m.conversation_id = ?
      ORDER BY m.id DESC
      LIMIT ?
    `).all(conversationId, limit).reverse();
  }

  const messages = hydrateMessages(database, rows, viewerId, viewerIsAdmin);
  const hasMore = rows.length === limit && opts.afterId == null;
  return { messages, has_more: hasMore };
}

function getSingleMessageHydrated(
  database: DbLike,
  messageId: number,
  viewerId: number,
  viewerIsAdmin: boolean,
) {
  const row = database.prepare(`
    SELECT m.*,
           u.display_name AS sender_name,
           u.avatar_color AS sender_avatar_color,
           ${personAvatarUrlSql('u')} AS sender_avatar_url
    FROM chat_messages m
    LEFT JOIN users u ON u.id = m.sender_id
    WHERE m.id = ?
  `).get(messageId);
  if (!row) return null;
  return hydrateMessages(database, [row], viewerId, viewerIsAdmin)[0] ?? null;
}

export function sendMessage(
  database: DbLike,
  actorId: number,
  actorIsAdmin: boolean,
  conversationId: number,
  input: { body?: unknown; reply_to_message_id?: unknown; attachments?: unknown },
) {
  const membership = requireParticipant(database, conversationId, actorId);
  const body = typeof input.body === 'string' ? input.body.trim() : '';
  if (body.length > MAX_MESSAGE_BODY_LENGTH) {
    throw new ChatServiceError(
      400,
      'message_too_long',
      `Message cannot exceed ${MAX_MESSAGE_BODY_LENGTH} characters`,
    );
  }

  const rawAttachments = Array.isArray(input.attachments) ? input.attachments : [];
  if (rawAttachments.length > MAX_CHAT_ATTACHMENTS_PER_MESSAGE) {
    throw new ChatServiceError(
      400,
      'too_many_attachments',
      `At most ${MAX_CHAT_ATTACHMENTS_PER_MESSAGE} photos can be attached per message`,
    );
  }
  if (!body && rawAttachments.length === 0) {
    throw new ChatServiceError(400, 'empty_message', 'Message text or a photo is required');
  }

  let replyToId: number | null = null;
  if (input.reply_to_message_id !== undefined && input.reply_to_message_id !== null && input.reply_to_message_id !== '') {
    const parsed = Number(input.reply_to_message_id);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new ChatServiceError(400, 'invalid_reply_target', 'Invalid reply target');
    }
    const target = database.prepare(
      'SELECT id FROM chat_messages WHERE id = ? AND conversation_id = ?',
    ).get(parsed, conversationId);
    if (!target) {
      throw new ChatServiceError(404, 'reply_target_not_found', 'Replied message not found in this conversation');
    }
    replyToId = parsed;
  }

  // Save media files first; clean them up if DB transaction fails
  const storedFiles: ReturnType<typeof saveChatImageFromDataUrl>[] = [];
  try {
    for (const item of rawAttachments as ChatAttachmentInput[]) {
      if (!item || typeof item !== 'object') {
        throw new ChatServiceError(400, 'invalid_attachment', 'Invalid attachment entry');
      }
      storedFiles.push(saveChatImageFromDataUrl(item.data_url, item.file_name));
    }
  } catch (err) {
    for (const f of storedFiles) deleteChatImage(f.storageKey);
    if (err instanceof ChatMediaError) {
      const status = err.reason === 'attachment_too_large' ? 413 : 400;
      throw new ChatServiceError(status, err.reason, err.message);
    }
    throw err;
  }

  let messageId: number;
  try {
    messageId = withTx(database, () => {
      const info = database.prepare(`
        INSERT INTO chat_messages (conversation_id, sender_id, body, reply_to_message_id)
        VALUES (?, ?, ?, ?)
      `).run(conversationId, actorId, body, replyToId);
      const mid = Number(info.lastInsertRowid);

      if (storedFiles.length > 0) {
        const attStmt = database.prepare(`
          INSERT INTO chat_attachments (message_id, conversation_id, storage_key, file_name, mime_type, size_bytes)
          VALUES (?, ?, ?, ?, ?, ?)
        `);
        for (const f of storedFiles) {
          attStmt.run(mid, conversationId, f.storageKey, f.fileName, f.mimeType, f.sizeBytes);
        }
      }

      database.prepare(`
        UPDATE chat_conversations
        SET last_message_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now'),
            updated_at      = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
        WHERE id = ?
      `).run(conversationId);

      // Sender has read up to their own newly sent message
      database.prepare(`
        UPDATE chat_participants
        SET last_read_message_id = CASE
              WHEN last_read_message_id IS NULL OR last_read_message_id < ? THEN ?
              ELSE last_read_message_id
            END,
            last_read_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
        WHERE conversation_id = ? AND user_id = ?
      `).run(mid, mid, conversationId, actorId);

      return mid;
    });
  } catch (err) {
    for (const f of storedFiles) deleteChatImage(f.storageKey);
    throw err;
  }

  const message = getSingleMessageHydrated(database, messageId, actorId, actorIsAdmin);
  const participantIds = getParticipantIds(database, conversationId);
  return {
    message,
    conversation_kind: membership.kind,
    conversation_title: membership.title,
    participant_ids: participantIds,
  };
}

export function editMessage(
  database: DbLike,
  actorId: number,
  actorIsAdmin: boolean,
  messageId: number,
  rawBody: unknown,
) {
  const existing = database.prepare(
    'SELECT id, conversation_id, sender_id, deleted_at FROM chat_messages WHERE id = ?',
  ).get(messageId) as { id: number; conversation_id: number; sender_id: number | null; deleted_at: string | null } | undefined;
  if (!existing) {
    throw new ChatServiceError(404, 'message_not_found', 'Message not found');
  }
  requireParticipant(database, Number(existing.conversation_id), actorId);
  if (existing.deleted_at) {
    throw new ChatServiceError(400, 'message_deleted', 'Cannot edit a deleted message');
  }
  if (existing.sender_id == null || Number(existing.sender_id) !== Number(actorId)) {
    throw new ChatServiceError(403, 'not_message_author', 'Only the message author can edit this message');
  }
  const body = typeof rawBody === 'string' ? rawBody.trim() : '';
  if (!body || body.length > MAX_MESSAGE_BODY_LENGTH) {
    throw new ChatServiceError(
      400,
      'invalid_message_body',
      `Message must be between 1 and ${MAX_MESSAGE_BODY_LENGTH} characters`,
    );
  }

  database.prepare(`
    UPDATE chat_messages
    SET body = ?, edited_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
    WHERE id = ?
  `).run(body, messageId);

  const message = getSingleMessageHydrated(database, messageId, actorId, actorIsAdmin);
  const participantIds = getParticipantIds(database, Number(existing.conversation_id));
  return { message, conversation_id: Number(existing.conversation_id), participant_ids: participantIds };
}

export function deleteMessage(
  database: DbLike,
  actorId: number,
  actorIsAdmin: boolean,
  messageId: number,
) {
  const existing = database.prepare(
    'SELECT id, conversation_id, sender_id, deleted_at FROM chat_messages WHERE id = ?',
  ).get(messageId) as { id: number; conversation_id: number; sender_id: number | null; deleted_at: string | null } | undefined;
  if (!existing) {
    throw new ChatServiceError(404, 'message_not_found', 'Message not found');
  }
  requireParticipant(database, Number(existing.conversation_id), actorId);
  const isMine = existing.sender_id != null && Number(existing.sender_id) === Number(actorId);
  if (!isMine && !actorIsAdmin) {
    throw new ChatServiceError(403, 'forbidden', 'Only the author or an admin can delete this message');
  }

  const storageKeys = withTx(database, () => {
    const keys = database.prepare(
      'SELECT storage_key FROM chat_attachments WHERE message_id = ?',
    ).all(messageId).map((r) => String(r.storage_key));

    database.prepare('DELETE FROM chat_attachments WHERE message_id = ?').run(messageId);
    database.prepare('DELETE FROM chat_message_reactions WHERE message_id = ?').run(messageId);
    database.prepare(`
      UPDATE chat_messages
      SET body = '',
          deleted_at = COALESCE(deleted_at, strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
          deleted_by = COALESCE(deleted_by, ?)
      WHERE id = ?
    `).run(actorId, messageId);
    return keys;
  });

  for (const key of storageKeys) deleteChatImage(key);

  const message = getSingleMessageHydrated(database, messageId, actorId, actorIsAdmin);
  const participantIds = getParticipantIds(database, Number(existing.conversation_id));
  return { message, conversation_id: Number(existing.conversation_id), participant_ids: participantIds };
}

export function toggleReaction(
  database: DbLike,
  actorId: number,
  messageId: number,
  rawEmoji: unknown,
) {
  const existing = database.prepare(
    'SELECT id, conversation_id, deleted_at FROM chat_messages WHERE id = ?',
  ).get(messageId) as { id: number; conversation_id: number; deleted_at: string | null } | undefined;
  if (!existing) {
    throw new ChatServiceError(404, 'message_not_found', 'Message not found');
  }
  requireParticipant(database, Number(existing.conversation_id), actorId);
  if (existing.deleted_at) {
    throw new ChatServiceError(400, 'message_deleted', 'Cannot react to a deleted message');
  }

  const emoji = typeof rawEmoji === 'string' ? rawEmoji.trim() : '';
  if (!emoji || emoji.length > MAX_EMOJI_LENGTH) {
    throw new ChatServiceError(400, 'invalid_emoji', 'A valid emoji is required');
  }

  const added = withTx(database, () => {
    const found = database.prepare(
      'SELECT 1 FROM chat_message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?',
    ).get(messageId, actorId, emoji);
    if (found) {
      database.prepare(
        'DELETE FROM chat_message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?',
      ).run(messageId, actorId, emoji);
      return false;
    }
    database.prepare(
      'INSERT INTO chat_message_reactions (message_id, user_id, emoji) VALUES (?, ?, ?)',
    ).run(messageId, actorId, emoji);
    return true;
  });

  const reactionRows = database.prepare(`
    SELECT r.emoji, r.user_id, u.display_name
    FROM chat_message_reactions r
    JOIN users u ON u.id = r.user_id
    WHERE r.message_id = ?
    ORDER BY r.created_at ASC
  `).all(messageId);

  const grouped = new Map<string, { emoji: string; count: number; reacted_by_me: boolean; user_names: string[] }>();
  for (const r of reactionRows) {
    let entry = grouped.get(r.emoji);
    if (!entry) {
      entry = { emoji: r.emoji, count: 0, reacted_by_me: false, user_names: [] };
      grouped.set(r.emoji, entry);
    }
    entry.count += 1;
    if (Number(r.user_id) === Number(actorId)) entry.reacted_by_me = true;
    if (r.display_name) entry.user_names.push(r.display_name);
  }

  const participantIds = getParticipantIds(database, Number(existing.conversation_id));
  return {
    message_id: Number(messageId),
    conversation_id: Number(existing.conversation_id),
    added,
    emoji,
    reactions: [...grouped.values()],
    participant_ids: participantIds,
  };
}

export function markConversationRead(
  database: DbLike,
  actorId: number,
  conversationId: number,
  rawMessageId?: unknown,
) {
  requireParticipant(database, conversationId, actorId);

  let targetMessageId: number | null = null;
  if (rawMessageId !== undefined && rawMessageId !== null && rawMessageId !== '') {
    const parsed = Number(rawMessageId);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new ChatServiceError(400, 'invalid_message_id', 'Invalid message_id');
    }
    targetMessageId = parsed;
  } else {
    const latest = database.prepare(
      'SELECT MAX(id) AS max_id FROM chat_messages WHERE conversation_id = ?',
    ).get(conversationId) as { max_id: number | null } | undefined;
    targetMessageId = latest?.max_id != null ? Number(latest.max_id) : null;
  }

  if (targetMessageId != null) {
    database.prepare(`
      UPDATE chat_participants
      SET last_read_message_id = CASE
            WHEN last_read_message_id IS NULL OR last_read_message_id < ? THEN ?
            ELSE last_read_message_id
          END,
          last_read_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
      WHERE conversation_id = ? AND user_id = ?
    `).run(targetMessageId, targetMessageId, conversationId, actorId);
  }

  const row = database.prepare(
    'SELECT last_read_message_id, last_read_at FROM chat_participants WHERE conversation_id = ? AND user_id = ?',
  ).get(conversationId, actorId) as { last_read_message_id: number | null; last_read_at: string | null } | undefined;

  const participantIds = getParticipantIds(database, conversationId);
  return {
    conversation_id: Number(conversationId),
    user_id: Number(actorId),
    last_read_message_id: row?.last_read_message_id != null ? Number(row.last_read_message_id) : null,
    last_read_at: row?.last_read_at ?? null,
    total_unread: getUnreadCountForUser(database, actorId),
    participant_ids: participantIds,
  };
}

export function getAttachmentForUser(database: DbLike, userId: number, attachmentId: number) {
  const row = database.prepare(`
    SELECT a.id, a.conversation_id, a.storage_key, a.file_name, a.mime_type, a.size_bytes
    FROM chat_attachments a
    JOIN chat_participants p
      ON p.conversation_id = a.conversation_id
     AND p.user_id = ?
    WHERE a.id = ?
  `).get(userId, attachmentId);
  if (!row) {
    throw new ChatServiceError(404, 'attachment_not_found', 'Attachment not found');
  }
  return row as {
    id: number;
    conversation_id: number;
    storage_key: string;
    file_name: string;
    mime_type: string;
    size_bytes: number;
  };
}
