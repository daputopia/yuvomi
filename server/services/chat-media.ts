/**
 * Module: Family Chat Media Storage
 * Purpose: Stores and serves photo attachments for chat messages on the
 *          persistent data volume (under <dirname(DB_PATH)>/chat-media or
 *          CHAT_MEDIA_DIR), with strict MIME and magic-byte validation and a
 *          5 MB per-photo size cap.
 * Dependencies: node:crypto, node:fs, node:os, node:path
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_UPLOAD_BYTES } from '../utils/upload-limit.js';

const MAX_CHAT_IMAGE_BYTES = MAX_UPLOAD_BYTES;
export const MAX_CHAT_ATTACHMENTS_PER_MESSAGE = 4;

const ALLOWED_EXT_BY_MIME: Readonly<Record<string, string>> = Object.freeze({
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
});

const DATA_URL_RE = /^data:(image\/(?:jpeg|jpg|png|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i;
const STORAGE_KEY_RE = /^[a-f0-9-]{36}\.(?:jpg|png|webp|gif)$/;

function resolveChatMediaDir(): string {
  const explicit = process.env.CHAT_MEDIA_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  const dbPath = process.env.DB_PATH?.trim();
  if (dbPath && dbPath !== ':memory:') {
    return path.join(path.dirname(path.resolve(dbPath)), 'chat-media');
  }
  return path.join(os.tmpdir(), 'yuvomi-chat-media');
}

function sniffImageMime(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return 'image/png';
  // GIF: GIF87a or GIF89a
  if (
    buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38
    && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61
  ) return 'image/gif';
  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) return 'image/webp';
  return null;
}

function sanitizeFileName(raw: unknown, fallbackExt: string): string {
  const base = typeof raw === 'string' ? path.basename(raw.trim()) : '';
  const cleaned = base.replace(/[^a-zA-Z0-9._ -]/g, '_').slice(0, 120).trim();
  return cleaned || `photo${fallbackExt}`;
}

type StoredChatImage = {
  storageKey: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
};

export function saveChatImageFromDataUrl(
  dataUrl: string,
  rawFileName?: unknown,
): StoredChatImage {
  if (typeof dataUrl !== 'string') {
    throw new ChatMediaError('invalid_attachment', 'Attachment data must be a base64 image data URL');
  }
  const match = DATA_URL_RE.exec(dataUrl.trim());
  if (!match) {
    throw new ChatMediaError('unsupported_media_type', 'Only JPEG, PNG, WebP, and GIF images are allowed');
  }
  const base64 = match[2].replace(/\s+/g, '');
  // Quick upper bound check before decoding
  const estimatedBytes = Math.floor((base64.length * 3) / 4);
  if (estimatedBytes > MAX_CHAT_IMAGE_BYTES + 64) {
    throw new ChatMediaError('attachment_too_large', 'Photo exceeds the 5 MB size limit');
  }
  const buffer = Buffer.from(base64, 'base64');
  if (buffer.length === 0) {
    throw new ChatMediaError('invalid_attachment', 'Photo is empty');
  }
  if (buffer.length > MAX_CHAT_IMAGE_BYTES) {
    throw new ChatMediaError('attachment_too_large', 'Photo exceeds the 5 MB size limit');
  }
  const sniffedMime = sniffImageMime(buffer);
  if (!sniffedMime || !ALLOWED_EXT_BY_MIME[sniffedMime]) {
    throw new ChatMediaError('unsupported_media_type', 'File content is not a valid JPEG, PNG, WebP, or GIF image');
  }
  const ext = ALLOWED_EXT_BY_MIME[sniffedMime];
  const storageKey = `${crypto.randomUUID()}${ext}`;
  const dir = resolveChatMediaDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  const target = path.join(dir, storageKey);
  fs.writeFileSync(target, buffer, { mode: 0o640 });
  return {
    storageKey,
    fileName: sanitizeFileName(rawFileName, ext),
    mimeType: sniffedMime,
    sizeBytes: buffer.length,
  };
}

export function readChatImage(storageKey: string): Buffer | null {
  if (!STORAGE_KEY_RE.test(storageKey)) return null;
  const fullPath = path.join(resolveChatMediaDir(), storageKey);
  try {
    return fs.readFileSync(fullPath);
  } catch {
    return null;
  }
}

export function deleteChatImage(storageKey: string): void {
  if (!STORAGE_KEY_RE.test(storageKey)) return;
  const fullPath = path.join(resolveChatMediaDir(), storageKey);
  try {
    fs.unlinkSync(fullPath);
  } catch {
    // Best-effort cleanup; ignore missing files
  }
}

export class ChatMediaError extends Error {
  reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.name = 'ChatMediaError';
    this.reason = reason;
  }
}
