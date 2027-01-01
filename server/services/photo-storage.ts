/**
 * Module: Photo album binary storage & household quota management
 * Purpose: Store and retrieve uploaded family photos, short videos, and thumbnails
 *          in the configured documents or data volume, with path-traversal guards
 *          and a configurable household storage limit.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { accessSync, statSync, constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_STORAGE_LIMIT_MB = 2048; // 2 GB household default
export const MIN_STORAGE_LIMIT_MB = 50;
export const MAX_STORAGE_LIMIT_MB = 1_048_576; // 1 TB
const DEFAULT_MAX_FILE_MB = 50;
export const MAX_THUMB_BYTES = 512 * 1024; // 512 KB
const STORAGE_LIMIT_CONFIG_KEY = 'photos_storage_limit_mb';

const SAFE_KEY_RE = /^(originals|thumbs)\/[0-9]{4}-[0-9]{2}\/[a-f0-9-]+\.[a-z0-9]{2,5}$/;

function getPhotoStorageDir(): string {
  const explicit = String(process.env.PHOTO_STORAGE_DIR || '').trim();
  if (explicit) return path.resolve(explicit);

  // Prefer the mounted /documents volume in Docker deployments (Synology NAS)
  // when it exists and is writable.
  const docBase = String(process.env.DOCUMENT_STORAGE_LOCAL_PATH || '/documents').trim() || '/documents';
  try {
    accessSync(docBase, fsConstants.W_OK);
    return path.join(path.resolve(docBase), 'photos');
  } catch {
    // Fall back to sibling of DB_PATH (data volume)
  }

  const dbPath = String(process.env.DB_PATH || '').trim();
  if (dbPath === ':memory:') {
    return path.join(os.tmpdir(), `yuvomi-photos-mem-${process.pid}`);
  }
  const resolvedDb = dbPath ? path.resolve(dbPath) : path.resolve('./data/yuvomi.db');
  return path.join(path.dirname(resolvedDb), 'photos');
}

export function getMaxPhotoFileBytes(): number {
  const raw = Number(process.env.PHOTO_MAX_FILE_MB);
  const mb = Number.isFinite(raw) && raw >= 1 && raw <= 500 ? raw : DEFAULT_MAX_FILE_MB;
  return Math.floor(mb * 1024 * 1024);
}

export function getPhotoStorageLimitMb(db: import('../authorize/index.ts').Database): {
  limitMb: number;
  limitBytes: number;
  envLocked: boolean;
} {
  const envRaw = process.env.PHOTO_STORAGE_LIMIT_MB;
  if (envRaw !== undefined && String(envRaw).trim() !== '') {
    const parsed = Number(envRaw);
    if (Number.isFinite(parsed) && parsed >= MIN_STORAGE_LIMIT_MB && parsed <= MAX_STORAGE_LIMIT_MB) {
      const limitMb = Math.floor(parsed);
      return { limitMb, limitBytes: limitMb * 1024 * 1024, envLocked: true };
    }
  }

  const row = db.prepare('SELECT value FROM sync_config WHERE key = ?').get(STORAGE_LIMIT_CONFIG_KEY) as { value?: string } | undefined;
  if (row?.value) {
    const parsed = Number(row.value);
    if (Number.isFinite(parsed) && parsed >= MIN_STORAGE_LIMIT_MB && parsed <= MAX_STORAGE_LIMIT_MB) {
      const limitMb = Math.floor(parsed);
      return { limitMb, limitBytes: limitMb * 1024 * 1024, envLocked: false };
    }
  }

  return {
    limitMb: DEFAULT_STORAGE_LIMIT_MB,
    limitBytes: DEFAULT_STORAGE_LIMIT_MB * 1024 * 1024,
    envLocked: false,
  };
}

export function setPhotoStorageLimitMb(db: import('../authorize/index.ts').Database, limitMb: number): number {
  const clamped = Math.max(MIN_STORAGE_LIMIT_MB, Math.min(MAX_STORAGE_LIMIT_MB, Math.floor(limitMb)));
  db.prepare(`
    INSERT INTO sync_config (key, value)
    VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value,
                                   updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  `).run(STORAGE_LIMIT_CONFIG_KEY, String(clamped));
  return clamped;
}

export function getHouseholdUsedBytes(db: import('../authorize/index.ts').Database): number {
  const row = db.prepare('SELECT COALESCE(SUM(size_bytes + thumb_bytes), 0) AS total FROM photo_items').get() as { total?: number } | undefined;
  return Number(row?.total || 0);
}

function resolveSafeStoragePath(storageKey: string): string | null {
  if (typeof storageKey !== 'string' || !SAFE_KEY_RE.test(storageKey)) return null;
  const root = getPhotoStorageDir();
  const full = path.resolve(root, storageKey);
  if (!full.startsWith(`${root}${path.sep}`)) return null;
  return full;
}

function monthBucket(): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export async function savePhotoBinary(
  kind: 'originals' | 'thumbs',
  ext: string,
  buffer: Buffer,
): Promise<string> {
  const safeExt = ext.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || 'bin';
  const key = `${kind}/${monthBucket()}/${randomUUID()}.${safeExt}`;
  const target = resolveSafeStoragePath(key);
  if (!target) throw new Error('Invalid generated storage key');
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmp, buffer);
  await fs.rename(tmp, target);
  return key;
}

export async function deletePhotoBinary(storageKey: string | null | undefined): Promise<void> {
  if (!storageKey) return;
  const target = resolveSafeStoragePath(storageKey);
  if (!target) return;
  try {
    await fs.unlink(target);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
}


export function statPhotoBinarySync(storageKey: string): { path: string; size: number } | null {
  const target = resolveSafeStoragePath(storageKey);
  if (!target) return null;
  try {
    const st = statSync(target);
    if (!st.isFile()) return null;
    return { path: target, size: st.size };
  } catch {
    return null;
  }
}
