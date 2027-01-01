/**
 * Module: Family Chat REST & SSE Routes
 * Purpose: Exposes /api/v1/chat endpoints for conversations, messages, photo
 *          attachments, emoji reactions, read receipts, unread counts, and
 *          Server-Sent Events (SSE) live updates, with Web Push notifications.
 * Dependencies: express, server/db.js, server/services/chat-*.ts,
 *               server/services/push.js, server/authorize/index.ts
 */
// @ts-expect-error express has no bundled type declarations
import { validateRequest } from '../api/validate-request.ts';
import express from 'express';
import * as db from '../db.js';
import { isAdminRequest } from '../middleware/require-admin.js';
import { actorForUser, authorize } from '../authorize/index.ts';
import { pushService } from '../services/push.js';
import { runExternalJob } from '../utils/restore-state.js';
import { createLogger } from '../logger.js';
import { publishChatEvent, subscribeChatEvents } from '../services/chat-hub.ts';
import { readChatImage } from '../services/chat-media.ts';
import {
  ChatServiceError,
  createGroupConversation,
  createOrGetDirectConversation,
  deleteMessage,
  editMessage,
  getAttachmentForUser,
  getParticipantIds,
  getUnreadCountForUser,
  listConversationsForUser,
  listHouseholdChatMembers,
  listMessages,
  markConversationRead,
  sendMessage,
  toggleReaction,
  updateGroupConversation,
} from '../services/chat-service.ts';

const log = createLogger('chat');
const router = express.Router();

function actorId(req: any): number {
  return Number(req.authUserId || req.session?.userId);
}

function parsePositiveInt(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

const CHAT_ERROR_TEXT: Readonly<Record<string, string>> = Object.freeze({
  conversation_not_found: 'Conversation not found.',
  invalid_member: 'A valid household member is required.',
  cannot_dm_self: 'Cannot start a direct chat with yourself.',
  member_not_found: 'Household member not found.',
  invalid_title: 'Group title must be between 1 and 80 characters.',
  too_few_members: 'Select at least one other household member.',
  cannot_modify_conversation: 'Only group conversations can be edited.',
  forbidden: 'You do not have permission for this action.',
  message_too_long: 'Message exceeds the maximum length.',
  too_many_attachments: 'Too many photos attached to this message.',
  empty_message: 'Message text or a photo is required.',
  invalid_reply_target: 'Invalid reply target.',
  reply_target_not_found: 'Replied message not found in this conversation.',
  invalid_attachment: 'Invalid photo attachment.',
  unsupported_media_type: 'Only JPEG, PNG, WebP, and GIF images are allowed.',
  attachment_too_large: 'Photo exceeds the upload size limit.',
  message_not_found: 'Message not found.',
  message_deleted: 'Message has been deleted.',
  not_message_author: 'Only the message author can edit this message.',
  invalid_message_body: 'Message text is invalid.',
  invalid_emoji: 'A valid emoji is required.',
  invalid_message_id: 'Invalid message id.',
  attachment_not_found: 'Attachment not found.',
});

function handleChatError(res: any, err: unknown) {
  if (err instanceof ChatServiceError) {
    const text = CHAT_ERROR_TEXT[err.reason] || 'Chat request could not be completed.';
    return res.status(err.status).json({ error: text, reason: err.reason });
  }
  throw err;
}

function notifyRecipientsByPush(
  database: any,
  senderId: number,
  recipientIds: number[],
  conversationId: number,
  conversationKind: string,
  conversationTitle: string | null,
  senderName: string,
  body: string,
  hasAttachment: boolean,
) {
  const targets = recipientIds.filter((uid) => Number(uid) !== Number(senderId));
  if (targets.length === 0) return;

  const title = conversationKind === 'direct'
    ? senderName
    : `${senderName} · ${conversationTitle || 'Family'}`;
  const preview = body
    ? (body.length > 120 ? `${body.slice(0, 117)}...` : body)
    : (hasAttachment ? 'Sent a photo' : 'New message');

  void runExternalJob(async () => {
    for (const uid of targets) {
      try {
        const user = database.prepare('SELECT id, role, family_role FROM users WHERE id = ?').get(uid);
        if (!user) continue;
        const actor = actorForUser(database, user);
        if (!authorize(actor, 'read', { module: 'chat' }).allowed) continue;
        await pushService.sendPushToUser(database, uid, {
          title,
          body: preview,
          url: `/chat?c=${conversationId}`,
          tag: `chat-conv-${conversationId}`,
        });
      } catch {
        // Best-effort push per recipient
      }
    }
  }).catch(() => log.warn('Could not dispatch chat push notifications'));
}

// GET /api/v1/chat/events — Server-Sent Events live stream
router.get('/events', validateRequest(), (req: any, res: any) => {
  const uid = actorId(req);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  subscribeChatEvents(uid, res);
});

// GET /api/v1/chat/members
router.get('/members', validateRequest(), (_req: any, res: any) => {
  res.json({ data: listHouseholdChatMembers(db.get()) });
});

// GET /api/v1/chat/unread-count
router.get('/unread-count', validateRequest(), (req: any, res: any) => {
  const unread_count = getUnreadCountForUser(db.get(), actorId(req));
  res.json({ data: { unread_count } });
});

// GET /api/v1/chat/conversations
router.get('/conversations', validateRequest(), (req: any, res: any) => {
  const data = listConversationsForUser(db.get(), actorId(req));
  res.json({ data });
});

// POST /api/v1/chat/conversations/direct
router.post('/conversations/direct', validateRequest(), (req: any, res: any) => {
  try {
    const conv = createOrGetDirectConversation(db.get(), actorId(req), Number(req.body?.user_id));
    if (conv) {
      publishChatEvent(
        conv.participants.map((p: any) => p.user_id),
        'conversation:updated',
        { conversation_id: conv.id },
      );
    }
    res.status(201).json({ data: conv });
  } catch (err) {
    handleChatError(res, err);
  }
});

// POST /api/v1/chat/conversations/group
router.post('/conversations/group', validateRequest(), (req: any, res: any) => {
  try {
    const conv = createGroupConversation(
      db.get(),
      actorId(req),
      req.body?.title,
      req.body?.member_ids,
    );
    if (conv) {
      publishChatEvent(
        conv.participants.map((p: any) => p.user_id),
        'conversation:updated',
        { conversation_id: conv.id },
      );
    }
    res.status(201).json({ data: conv });
  } catch (err) {
    handleChatError(res, err);
  }
});

// PATCH /api/v1/chat/conversations/:id
router.patch('/conversations/:id', validateRequest(), (req: any, res: any) => {
  const convId = parsePositiveInt(req.params.id);
  if (!convId) return res.status(400).json({ error: 'Invalid conversation id', reason: 'invalid_id' });
  try {
    const beforeParticipants = getParticipantIds(db.get(), convId);
    const conv = updateGroupConversation(
      db.get(),
      actorId(req),
      isAdminRequest(req),
      convId,
      {
        title: req.body?.title,
        add_member_ids: req.body?.add_member_ids,
        remove_member_ids: req.body?.remove_member_ids,
      },
    );
    const afterParticipants = getParticipantIds(db.get(), convId);
    publishChatEvent(
      [...new Set([...beforeParticipants, ...afterParticipants])],
      'conversation:updated',
      { conversation_id: convId },
    );
    res.json({ data: conv });
  } catch (err) {
    handleChatError(res, err);
  }
});

// GET /api/v1/chat/conversations/:id/messages
router.get('/conversations/:id/messages', validateRequest(), (req: any, res: any) => {
  const convId = parsePositiveInt(req.params.id);
  if (!convId) return res.status(400).json({ error: 'Invalid conversation id', reason: 'invalid_id' });
  try {
    const beforeId = parsePositiveInt(req.query?.before);
    const afterId = parsePositiveInt(req.query?.after);
    const limit = parsePositiveInt(req.query?.limit) ?? undefined;
    const result = listMessages(db.get(), actorId(req), isAdminRequest(req), convId, {
      beforeId,
      afterId,
      limit,
    });
    res.json({ data: result.messages, meta: { has_more: result.has_more } });
  } catch (err) {
    handleChatError(res, err);
  }
});

// POST /api/v1/chat/conversations/:id/messages
router.post('/conversations/:id/messages', validateRequest(), (req: any, res: any) => {
  const convId = parsePositiveInt(req.params.id);
  if (!convId) return res.status(400).json({ error: 'Invalid conversation id', reason: 'invalid_id' });
  try {
    const database = db.get();
    const uid = actorId(req);
    const result = sendMessage(database, uid, isAdminRequest(req), convId, {
      body: req.body?.body,
      reply_to_message_id: req.body?.reply_to_message_id,
      attachments: req.body?.attachments,
    });

    if (result.message) {
      publishChatEvent(result.participant_ids, 'message:new', {
        conversation_id: convId,
        message_id: result.message.id,
        sender_id: uid,
      });
      notifyRecipientsByPush(
        database,
        uid,
        result.participant_ids,
        convId,
        result.conversation_kind,
        result.conversation_title,
        result.message.sender_name || 'Family',
        result.message.body,
        result.message.attachments.length > 0,
      );
    }

    res.status(201).json({ data: result.message });
  } catch (err) {
    handleChatError(res, err);
  }
});

// POST /api/v1/chat/conversations/:id/read
router.post('/conversations/:id/read', validateRequest(), (req: any, res: any) => {
  const convId = parsePositiveInt(req.params.id);
  if (!convId) return res.status(400).json({ error: 'Invalid conversation id', reason: 'invalid_id' });
  try {
    const result = markConversationRead(db.get(), actorId(req), convId, req.body?.message_id);
    publishChatEvent(result.participant_ids, 'read:updated', {
      conversation_id: result.conversation_id,
      user_id: result.user_id,
      last_read_message_id: result.last_read_message_id,
    });
    res.json({
      data: {
        conversation_id: result.conversation_id,
        last_read_message_id: result.last_read_message_id,
        last_read_at: result.last_read_at,
        total_unread: result.total_unread,
      },
    });
  } catch (err) {
    handleChatError(res, err);
  }
});

// PATCH /api/v1/chat/messages/:id
router.patch('/messages/:id', validateRequest(), (req: any, res: any) => {
  const messageId = parsePositiveInt(req.params.id);
  if (!messageId) return res.status(400).json({ error: 'Invalid message id', reason: 'invalid_id' });
  try {
    const result = editMessage(db.get(), actorId(req), isAdminRequest(req), messageId, req.body?.body);
    publishChatEvent(result.participant_ids, 'message:updated', {
      conversation_id: result.conversation_id,
      message_id: messageId,
    });
    res.json({ data: result.message });
  } catch (err) {
    handleChatError(res, err);
  }
});

// DELETE /api/v1/chat/messages/:id
router.delete('/messages/:id', validateRequest(), (req: any, res: any) => {
  const messageId = parsePositiveInt(req.params.id);
  if (!messageId) return res.status(400).json({ error: 'Invalid message id', reason: 'invalid_id' });
  try {
    const result = deleteMessage(db.get(), actorId(req), isAdminRequest(req), messageId);
    publishChatEvent(result.participant_ids, 'message:deleted', {
      conversation_id: result.conversation_id,
      message_id: messageId,
    });
    res.json({ data: result.message });
  } catch (err) {
    handleChatError(res, err);
  }
});

// POST /api/v1/chat/messages/:id/reactions
router.post('/messages/:id/reactions', validateRequest(), (req: any, res: any) => {
  const messageId = parsePositiveInt(req.params.id);
  if (!messageId) return res.status(400).json({ error: 'Invalid message id', reason: 'invalid_id' });
  try {
    const result = toggleReaction(db.get(), actorId(req), messageId, req.body?.emoji);
    publishChatEvent(result.participant_ids, 'reaction:updated', {
      conversation_id: result.conversation_id,
      message_id: result.message_id,
    });
    res.json({
      data: {
        message_id: result.message_id,
        added: result.added,
        emoji: result.emoji,
        reactions: result.reactions,
      },
    });
  } catch (err) {
    handleChatError(res, err);
  }
});

// GET /api/v1/chat/attachments/:id
router.get('/attachments/:id', validateRequest(), (req: any, res: any) => {
  const attId = parsePositiveInt(req.params.id);
  if (!attId) return res.status(400).json({ error: 'Invalid attachment id', reason: 'invalid_id' });
  try {
    const att = getAttachmentForUser(db.get(), actorId(req), attId);
    const buf = readChatImage(att.storage_key);
    if (!buf) {
      return res.status(404).json({ error: 'Attachment file missing', reason: 'attachment_missing' });
    }
    res.setHeader('Content-Type', att.mime_type);
    res.setHeader('Content-Length', String(buf.length));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('Content-Disposition', `inline; filename="${att.file_name.replace(/"/g, '')}"`);
    res.send(buf);
  } catch (err) {
    handleChatError(res, err);
  }
});

export default router;
