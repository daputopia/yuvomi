/**
 * Test: Family Chat routes (conversations, messages, attachments, reactions,
 *       read receipts, edit/delete, permissions, SSE live stream).
 * Run:  node --test test/test-chat-routes.js
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tempDir } from './tmp-dir.js';

const mediaDir = tempDir('yuvomi-chat-test-');
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret';
process.env.DB_PATH = ':memory:';
process.env.CHAT_MEDIA_DIR = mediaDir;

import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error express has no bundled types
import express from 'express';

const dbmod = await import('../server/db.js');
const { default: chatRouter } = await import('../server/routes/chat.ts');
const { createErrorHandler } = await import('../server/middleware/error-handler.js');

const db = dbmod.get();

// Seed David (admin), Kim (member), Lucia (child), Andreas (child)
const DAVID = Number(db.prepare(
  "INSERT INTO users (username, display_name, password_hash, role, family_role) VALUES ('david','David','x','admin','dad')",
).run().lastInsertRowid);
const KIM = Number(db.prepare(
  "INSERT INTO users (username, display_name, password_hash, role, family_role) VALUES ('kim','Kim','x','member','mom')",
).run().lastInsertRowid);
const LUCIA = Number(db.prepare(
  "INSERT INTO users (username, display_name, password_hash, role, family_role) VALUES ('lucia','Lucia','x','member','child')",
).run().lastInsertRowid);
const ANDREAS = Number(db.prepare(
  "INSERT INTO users (username, display_name, password_hash, role, family_role) VALUES ('andreas','Andreas','x','member','child')",
).run().lastInsertRowid);

let actor = { id: DAVID, role: 'admin' };

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use((/** @type {any} */ req, /** @type {any} */ _res, /** @type {any} */ next) => {
  req.authUserId = actor.id;
  req.authRole = actor.role;
  req.session = { userId: actor.id, role: actor.role };
  next();
});
app.use('/api/v1/chat', chatRouter);
app.use(createErrorHandler({ warn: () => {}, error: () => {} }));

const server = app.listen(0, '127.0.0.1');
const baseUrl = await new Promise((resolve) => {
  server.on('listening', () => {
    const addr = /** @type {{ port: number }} */ (server.address());
    resolve(`http://127.0.0.1:${addr.port}/api/v1/chat`);
  });
});

// Valid 1x1 transparent PNG
const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const PNG_1X1_DATA_URL = `data:image/png;base64,${PNG_1X1_BASE64}`;

/** @param {string} method @param {string} urlPath @param {any} [body] */
async function call(method, urlPath, body) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-json */ }
  return { status: res.status, body: json, headers: res.headers };
}

test.after(() => {
  server.close();
  fs.rmSync(mediaDir, { recursive: true, force: true });
});

test('Family room is auto-created with all active household members including children', async () => {
  actor = { id: DAVID, role: 'admin' };
  const r = await call('GET', '/conversations');
  assert.equal(r.status, 200);
  assert.equal(r.body.data.length, 1);
  const fam = r.body.data[0];
  assert.equal(fam.kind, 'family');
  assert.equal(fam.title, 'Family');
  const participantIds = fam.participants.map((/** @type {any} */ p) => p.user_id).sort((/** @type {number} */ a, /** @type {number} */ b) => a - b);
  assert.deepEqual(participantIds, [DAVID, KIM, LUCIA, ANDREAS].sort((a, b) => a - b));
});

test('1:1 direct chat deduplicates regardless of who initiates and rejects self-DM', async () => {
  actor = { id: DAVID, role: 'admin' };
  const selfRes = await call('POST', '/conversations/direct', { user_id: DAVID });
  assert.equal(selfRes.status, 400);

  const dm1 = await call('POST', '/conversations/direct', { user_id: KIM });
  assert.equal(dm1.status, 201);
  assert.equal(dm1.body.data.kind, 'direct');
  assert.equal(dm1.body.data.title, 'Kim');

  actor = { id: KIM, role: 'member' };
  const dm2 = await call('POST', '/conversations/direct', { user_id: DAVID });
  assert.equal(dm2.status, 201);
  assert.equal(dm2.body.data.id, dm1.body.data.id);
  assert.equal(dm2.body.data.title, 'David');
});

test('Small-group conversation creation, rename, and member updates enforce owner/admin permissions', async () => {
  actor = { id: KIM, role: 'member' };
  const grp = await call('POST', '/conversations/group', {
    title: 'Dance Carpool',
    member_ids: [LUCIA],
  });
  assert.equal(grp.status, 201);
  assert.equal(grp.body.data.kind, 'group');
  assert.equal(grp.body.data.title, 'Dance Carpool');
  const groupId = grp.body.data.id;

  // Lucia (non-owner member) cannot rename group
  actor = { id: LUCIA, role: 'member' };
  const forbidden = await call('PATCH', `/conversations/${groupId}`, { title: 'Hacked' });
  assert.equal(forbidden.status, 403);

  // Kim (owner) can rename and add David
  actor = { id: KIM, role: 'member' };
  const renamed = await call('PATCH', `/conversations/${groupId}`, {
    title: 'Dance & Acro',
    add_member_ids: [DAVID],
  });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.data.title, 'Dance & Acro');
  assert.equal(renamed.body.data.participants.length, 3);
});

test('Messages, replies, reactions, unread counts, and read receipts work end-to-end', async () => {
  actor = { id: DAVID, role: 'admin' };
  const convs = await call('GET', '/conversations');
  const familyId = convs.body.data.find((/** @type {any} */ c) => c.kind === 'family').id;

  // David sends a message with emoji
  const m1 = await call('POST', `/conversations/${familyId}/messages`, {
    body: 'Dinner at 6pm! 🍕',
  });
  assert.equal(m1.status, 201);
  assert.equal(m1.body.data.body, 'Dinner at 6pm! 🍕');
  const msg1Id = m1.body.data.id;

  // Lucia (child) sees 1 unread message
  actor = { id: LUCIA, role: 'member' };
  const unreadBefore = await call('GET', '/unread-count');
  assert.equal(unreadBefore.status, 200);
  assert.equal(unreadBefore.body.data.unread_count, 1);

  // Lucia replies and reacts
  const m2 = await call('POST', `/conversations/${familyId}/messages`, {
    body: 'Yay pizza!!',
    reply_to_message_id: msg1Id,
  });
  assert.equal(m2.status, 201);
  assert.equal(m2.body.data.reply_to.id, msg1Id);
  assert.equal(m2.body.data.reply_to.sender_name, 'David');

  const reactOn = await call('POST', `/messages/${msg1Id}/reactions`, { emoji: '❤️' });
  assert.equal(reactOn.status, 200);
  assert.equal(reactOn.body.data.added, true);
  assert.equal(reactOn.body.data.reactions[0].count, 1);

  // Toggle reaction off
  const reactOff = await call('POST', `/messages/${msg1Id}/reactions`, { emoji: '❤️' });
  assert.equal(reactOff.status, 200);
  assert.equal(reactOff.body.data.added, false);
  assert.equal(reactOff.body.data.reactions.length, 0);

  // Mark read clears Lucia's unread count
  const readRes = await call('POST', `/conversations/${familyId}/read`, { message_id: m2.body.data.id });
  assert.equal(readRes.status, 200);
  assert.equal(readRes.body.data.total_unread, 0);
});

test('Photo attachments are stored on disk, served to participants only, and reject non-images', async () => {
  actor = { id: DAVID, role: 'admin' };
  const dm = await call('POST', '/conversations/direct', { user_id: KIM });
  const dmId = dm.body.data.id;

  // Reject bogus non-image base64
  const bad = await call('POST', `/conversations/${dmId}/messages`, {
    body: 'not an image',
    attachments: [{ file_name: 'fake.png', data_url: 'data:image/png;base64,SGVsbG8gd29ybGQ=' }],
  });
  assert.equal(bad.status, 400);

  // Accept valid PNG
  const good = await call('POST', `/conversations/${dmId}/messages`, {
    body: 'Check this out',
    attachments: [{ file_name: 'recital.png', data_url: PNG_1X1_DATA_URL }],
  });
  assert.equal(good.status, 201);
  assert.equal(good.body.data.attachments.length, 1);
  const att = good.body.data.attachments[0];
  assert.equal(att.mime_type, 'image/png');

  // Kim (participant) can fetch attachment bytes
  actor = { id: KIM, role: 'member' };
  const imgRes = await fetch(`${baseUrl}/attachments/${att.id}`);
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get('content-type'), 'image/png');
  assert.equal(imgRes.headers.get('x-content-type-options'), 'nosniff');
  const bytes = Buffer.from(await imgRes.arrayBuffer());
  assert.deepEqual(bytes, Buffer.from(PNG_1X1_BASE64, 'base64'));

  // Andreas (non-participant of David-Kim DM) gets 404
  actor = { id: ANDREAS, role: 'member' };
  const denied = await fetch(`${baseUrl}/attachments/${att.id}`);
  assert.equal(denied.status, 404);
});

test('Message edit by author and delete by author or admin', async () => {
  actor = { id: KIM, role: 'member' };
  const convs = await call('GET', '/conversations');
  const familyId = convs.body.data.find((/** @type {any} */ c) => c.kind === 'family').id;

  const sent = await call('POST', `/conversations/${familyId}/messages`, { body: 'Orig text' });
  const msgId = sent.body.data.id;

  // Lucia cannot edit Kim's message
  actor = { id: LUCIA, role: 'member' };
  assert.equal((await call('PATCH', `/messages/${msgId}`, { body: 'Nope' })).status, 403);
  // Lucia cannot delete Kim's message
  assert.equal((await call('DELETE', `/messages/${msgId}`)).status, 403);

  // Kim can edit her own message
  actor = { id: KIM, role: 'member' };
  const edited = await call('PATCH', `/messages/${msgId}`, { body: 'Updated text' });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.data.body, 'Updated text');
  assert.ok(edited.body.data.edited_at);

  // David (admin) can delete Kim's message
  actor = { id: DAVID, role: 'admin' };
  const deleted = await call('DELETE', `/messages/${msgId}`);
  assert.equal(deleted.status, 200);
  assert.ok(deleted.body.data.deleted_at);
  assert.equal(deleted.body.data.body, '');
});

test('SSE /events streams live message:new notifications to connected participants', async () => {
  actor = { id: KIM, role: 'member' };
  const convs = await call('GET', '/conversations');
  const familyId = convs.body.data.find((/** @type {any} */ c) => c.kind === 'family').id;

  const controller = new AbortController();
  const sseRes = await fetch(`${baseUrl}/events`, { signal: controller.signal });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);

  assert.ok(sseRes.body);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  // Wait for initial connected event
  while (!buffer.includes('event: connected')) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
  }
  assert.ok(buffer.includes('event: connected'));

  // Now David posts a message; Kim's open SSE stream must receive message:new
  actor = { id: DAVID, role: 'admin' };
  const sent = await call('POST', `/conversations/${familyId}/messages`, { body: 'Live ping!' });
  assert.equal(sent.status, 201);

  while (!buffer.includes('event: message:new')) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
  }
  assert.ok(buffer.includes('event: message:new'));
  assert.ok(buffer.includes(`"message_id":${sent.body.data.id}`));
  controller.abort();
});
