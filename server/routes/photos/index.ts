/**
 * Module: Family Photo Albums API (/api/v1/photos)
 * Purpose: Shared family albums, multi-photo/video uploads with server-side
 *          thumbnails, favorites, captions, comments, reactions, downloads,
 *          recent family-wall feed, and admin per-member storage usage.
 */

import { validateRequest } from '../../api/validate-request.ts';
// @ts-expect-error express 5 ships no type declarations (TS7016)
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import * as db from '../../db.js';
import { withTx } from '../../db/tx.ts';
import { sqlInList } from '../../utils/sql-in-list.ts';
import { householdMemberSql } from '../../services/household-members.js';
import { requireAdmin } from '../../auth.js';
import { isAdminRequest } from '../../middleware/require-admin.js';
import { createLogger } from '../../logger.js';
import {
  ALLOWED_THUMB_MIMES,
  detectMediaSignature,
  generateServerThumbnail,
  readImageDimensions,
} from '../../services/photo-thumbnails.ts';
import {
  MAX_STORAGE_LIMIT_MB,
  MAX_THUMB_BYTES,
  MIN_STORAGE_LIMIT_MB,
  deletePhotoBinary,
  getHouseholdUsedBytes,
  getMaxPhotoFileBytes,
  getPhotoStorageLimitMb,
  savePhotoBinary,
  setPhotoStorageLimitMb,
  statPhotoBinarySync,
} from '../../services/photo-storage.ts';

const router = express.Router();
const log = createLogger('Photos');

const MAX_ALBUM_NAME = 120;
const MAX_ALBUM_DESC = 500;
const MAX_CAPTION = 1000;
const MAX_COMMENT = 2000;
const MAX_EMOJI_LEN = 16;

interface AuthReq {
  authUserId?: number | null;
  authRole?: string | null;
  params: Record<string, string>;
  query: Record<string, unknown>;
  body: Record<string, unknown>;
  headers: Record<string, string | string[] | undefined>;
}
interface HttpRes {
  status(code: number): HttpRes;
  json(payload: unknown): HttpRes;
  end(payload?: unknown): HttpRes;
  setHeader(name: string, value: string): void;
}
type NextFn = (err?: unknown) => void;

function actorUserId(req: AuthReq): number | null {
  return typeof req.authUserId === 'number' && Number.isInteger(req.authUserId) ? req.authUserId : null;
}

function parsePositiveInt(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function safeDecodeHeader(val: unknown, maxLen: number): string {
  if (typeof val !== 'string' || !val) return '';
  try {
    return decodeURIComponent(val).trim().slice(0, maxLen);
  } catch {
    return val.trim().slice(0, maxLen);
  }
}

function sanitizeDownloadFilename(raw: string, fallbackExt: string): string {
  const base = path.basename(raw || '').replace(/[\r\n"\\/]+/g, '_').trim();
  if (!base) return `photo.${fallbackExt}`;
  return base.slice(0, 160);
}

interface RawPhotoRow {
  id: number;
  album_id: number;
  album_name?: string;
  uploader_id: number | null;
  uploader_name: string | null;
  media_type: 'image' | 'video';
  mime_type: string;
  original_filename: string;
  storage_key: string;
  thumb_key: string | null;
  size_bytes: number;
  thumb_bytes: number;
  width: number | null;
  height: number | null;
  duration_sec: number | null;
  caption: string;
  taken_at: string | null;
  created_at: string;
  updated_at: string;
  favorite_count?: number;
  is_favorite?: number;
  comment_count?: number;
}

interface ReactionGroup {
  emoji: string;
  count: number;
  reacted_by_me: boolean;
}

function fetchReactionsMap(
  database: ReturnType<typeof db.get>,
  photoIds: number[],
  userId: number | null,
): Map<number, ReactionGroup[]> {
  const map = new Map<number, ReactionGroup[]>();
  if (photoIds.length === 0) return map;
  const idList = sqlInList(photoIds);
  const rows = database.prepare(`
    SELECT photo_id, emoji,
           COUNT(*) AS count,
           MAX(CASE WHEN user_id = ? THEN 1 ELSE 0 END) AS reacted_by_me
    FROM photo_reactions
    WHERE photo_id IN (${idList.sql})
    GROUP BY photo_id, emoji
    ORDER BY count DESC, emoji ASC
  `).all(userId ?? -1, idList.param) as Array<{
    photo_id: number;
    emoji: string;
    count: number;
    reacted_by_me: number;
  }>;

  for (const r of rows) {
    let list = map.get(r.photo_id);
    if (!list) {
      list = [];
      map.set(r.photo_id, list);
    }
    list.push({
      emoji: r.emoji,
      count: Number(r.count),
      reacted_by_me: Boolean(r.reacted_by_me),
    });
  }
  return map;
}

function serializePhoto(
  row: RawPhotoRow,
  userId: number | null,
  isAdmin: boolean,
  reactionsMap: Map<number, ReactionGroup[]>,
) {
  const canManage = isAdmin || (userId !== null && row.uploader_id === userId);
  return {
    id: row.id,
    album_id: row.album_id,
    ...(row.album_name !== undefined ? { album_name: row.album_name } : {}),
    uploader_id: row.uploader_id,
    uploader_name: row.uploader_name || 'Family member',
    media_type: row.media_type,
    mime_type: row.mime_type,
    original_filename: row.original_filename,
    size_bytes: Number(row.size_bytes || 0),
    thumb_bytes: Number(row.thumb_bytes || 0),
    width: row.width ?? null,
    height: row.height ?? null,
    duration_sec: row.duration_sec ?? null,
    caption: row.caption || '',
    taken_at: row.taken_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    has_thumb: Boolean(row.thumb_key),
    thumb_url: `/api/v1/photos/${row.id}/thumb`,
    file_url: `/api/v1/photos/${row.id}/file`,
    download_url: `/api/v1/photos/${row.id}/download`,
    is_favorite: Boolean(row.is_favorite),
    favorite_count: Number(row.favorite_count || 0),
    comment_count: Number(row.comment_count || 0),
    reactions: reactionsMap.get(row.id) || [],
    can_edit: canManage,
    can_delete: canManage,
  };
}

// --------------------------------------------------------
// Albums
// --------------------------------------------------------

router.get('/albums', validateRequest(), (req: AuthReq, res: HttpRes) => {
  const database = db.get();
  const userId = actorUserId(req);
  const isAdmin = isAdminRequest(req);

  const albums = database.prepare(`
    SELECT
      a.id,
      a.name,
      a.description,
      a.cover_photo_id,
      a.created_by,
      u.display_name AS creator_name,
      a.created_at,
      a.updated_at,
      COUNT(p.id) AS item_count,
      COALESCE(SUM(CASE WHEN p.media_type = 'video' THEN 1 ELSE 0 END), 0) AS video_count,
      COALESCE(
        a.cover_photo_id,
        (SELECT p2.id FROM photo_items p2 WHERE p2.album_id = a.id ORDER BY p2.created_at DESC, p2.id DESC LIMIT 1)
      ) AS effective_cover_id
    FROM photo_albums a
    LEFT JOIN users u ON u.id = a.created_by
    LEFT JOIN photo_items p ON p.album_id = a.id
    GROUP BY a.id
    ORDER BY a.updated_at DESC, a.id DESC
  `).all() as Array<{
    id: number;
    name: string;
    description: string;
    cover_photo_id: number | null;
    created_by: number | null;
    creator_name: string | null;
    created_at: string;
    updated_at: string;
    item_count: number;
    video_count: number;
    effective_cover_id: number | null;
  }>;

  const favRow = database.prepare(`
    SELECT COUNT(DISTINCT photo_id) AS cnt,
           (SELECT pf2.photo_id FROM photo_favorites pf2 ORDER BY pf2.created_at DESC LIMIT 1) AS cover_id
    FROM photo_favorites
  `).get() as { cnt?: number; cover_id?: number | null } | undefined;

  const totalItemsRow = database.prepare('SELECT COUNT(*) AS cnt FROM photo_items').get() as { cnt?: number } | undefined;
  const usedBytes = getHouseholdUsedBytes(database);
  const quota = getPhotoStorageLimitMb(database);

  const data = albums.map((a) => {
    const canManage = isAdmin || (userId !== null && a.created_by === userId);
    return {
      id: a.id,
      name: a.name,
      description: a.description || '',
      cover_photo_id: a.cover_photo_id,
      effective_cover_id: a.effective_cover_id,
      cover_url: a.effective_cover_id ? `/api/v1/photos/${a.effective_cover_id}/thumb` : null,
      created_by: a.created_by,
      creator_name: a.creator_name || 'Family member',
      item_count: Number(a.item_count || 0),
      video_count: Number(a.video_count || 0),
      created_at: a.created_at,
      updated_at: a.updated_at,
      can_manage: canManage,
    };
  });

  res.json({
    data,
    meta: {
      favorites_count: Number(favRow?.cnt || 0),
      favorites_cover_url: favRow?.cover_id ? `/api/v1/photos/${favRow.cover_id}/thumb` : null,
      total_items: Number(totalItemsRow?.cnt || 0),
      is_admin: isAdmin,
      max_file_bytes: getMaxPhotoFileBytes(),
      storage: {
        used_bytes: usedBytes,
        limit_bytes: quota.limitBytes,
        limit_mb: quota.limitMb,
        percent_used: quota.limitBytes > 0 ? Math.min(100, Math.round((usedBytes / quota.limitBytes) * 1000) / 10) : 0,
      },
    },
  });
});

router.post('/albums', validateRequest(), (req: AuthReq, res: HttpRes) => {
  const name = typeof req.body?.name === 'string' ? (req.body.name as string).trim() : '';
  const description = typeof req.body?.description === 'string' ? (req.body.description as string).trim() : '';
  if (!name) return res.status(400).json({ error: 'Album name is required.' });
  if (name.length > MAX_ALBUM_NAME) {
    return res.status(400).json({ error: `Album name must be at most ${MAX_ALBUM_NAME} characters.` });
  }
  if (description.length > MAX_ALBUM_DESC) {
    return res.status(400).json({ error: `Description must be at most ${MAX_ALBUM_DESC} characters.` });
  }

  const database = db.get();
  const userId = actorUserId(req);
  const info = database.prepare(`
    INSERT INTO photo_albums (name, description, created_by)
    VALUES (?, ?, ?)
  `).run(name, description, userId);

  const album = database.prepare(`
    SELECT a.*, u.display_name AS creator_name
    FROM photo_albums a
    LEFT JOIN users u ON u.id = a.created_by
    WHERE a.id = ?
  `).get(info.lastInsertRowid) as Record<string, unknown>;

  res.status(201).json({
    data: {
      ...album,
      item_count: 0,
      video_count: 0,
      effective_cover_id: null,
      cover_url: null,
      can_manage: true,
    },
  });
});

router.patch('/albums/:albumId', validateRequest(), (req: AuthReq, res: HttpRes) => {
  const albumId = parsePositiveInt(req.params.albumId);
  if (!albumId) return res.status(400).json({ error: 'Invalid album id.' });

  const database = db.get();
  const album = database.prepare('SELECT * FROM photo_albums WHERE id = ?').get(albumId) as {
    id: number;
    name: string;
    description: string;
    cover_photo_id: number | null;
    created_by: number | null;
  } | undefined;
  if (!album) return res.status(404).json({ error: 'Album not found.' });

  const userId = actorUserId(req);
  const isAdmin = isAdminRequest(req);
  if (!isAdmin && album.created_by !== userId) {
    return res.status(403).json({ error: 'Only the album creator or an admin can edit this album.', reason: 'not_album_owner' });
  }

  let nextName = album.name;
  let nextDesc = album.description;
  let nextCover = album.cover_photo_id;

  if ((req.body as Record<string, unknown>)?.name !== undefined) {
    const trimmed = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    if (!trimmed) return res.status(400).json({ error: 'Album name cannot be empty.' });
    if (trimmed.length > MAX_ALBUM_NAME) {
      return res.status(400).json({ error: `Album name must be at most ${MAX_ALBUM_NAME} characters.` });
    }
    nextName = trimmed;
  }

  if ((req.body as Record<string, unknown>)?.description !== undefined) {
    const trimmed = typeof req.body.description === 'string' ? req.body.description.trim() : '';
    if (trimmed.length > MAX_ALBUM_DESC) {
      return res.status(400).json({ error: `Description must be at most ${MAX_ALBUM_DESC} characters.` });
    }
    nextDesc = trimmed;
  }

  if ((req.body as Record<string, unknown>)?.cover_photo_id !== undefined) {
    if (req.body.cover_photo_id === null) {
      nextCover = null;
    } else {
      const pid = parsePositiveInt(req.body.cover_photo_id);
      if (!pid) return res.status(400).json({ error: 'Invalid cover_photo_id.' });
      const photo = database.prepare('SELECT id FROM photo_items WHERE id = ? AND album_id = ?').get(pid, albumId);
      if (!photo) return res.status(404).json({ error: 'Cover photo must belong to this album.' });
      nextCover = pid;
    }
  }

  database.prepare(`
    UPDATE photo_albums
    SET name = ?, description = ?, cover_photo_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
    WHERE id = ?
  `).run(nextName, nextDesc, nextCover, albumId);

  const updated = database.prepare('SELECT * FROM photo_albums WHERE id = ?').get(albumId);
  res.json({ data: updated });
});

router.delete('/albums/:albumId', validateRequest(), async (req: AuthReq, res: HttpRes) => {
  const albumId = parsePositiveInt(req.params.albumId);
  if (!albumId) return res.status(400).json({ error: 'Invalid album id.' });

  const database = db.get();
  const album = database.prepare('SELECT id, created_by FROM photo_albums WHERE id = ?').get(albumId) as {
    id: number;
    created_by: number | null;
  } | undefined;
  if (!album) return res.status(404).json({ error: 'Album not found.' });

  const userId = actorUserId(req);
  const isAdmin = isAdminRequest(req);
  if (!isAdmin && album.created_by !== userId) {
    return res.status(403).json({ error: 'Only the album creator or an admin can delete this album.', reason: 'not_album_owner' });
  }

  const keys = database.prepare('SELECT storage_key, thumb_key FROM photo_items WHERE album_id = ?').all(albumId) as Array<{
    storage_key: string;
    thumb_key: string | null;
  }>;

  database.prepare('DELETE FROM photo_albums WHERE id = ?').run(albumId);

  for (const row of keys) {
    try {
      await deletePhotoBinary(row.storage_key);
      await deletePhotoBinary(row.thumb_key);
    } catch (err) {
      log.warn('Failed to unlink photo binary during album deletion', { err: String(err) });
    }
  }

  res.json({ data: { deleted: true, id: albumId } });
});

// --------------------------------------------------------
// Recent Family Wall feed (for dashboard widget & quick view)
// --------------------------------------------------------

router.get('/recent', validateRequest(), (req: AuthReq, res: HttpRes) => {
  const database = db.get();
  const userId = actorUserId(req);
  const isAdmin = isAdminRequest(req);
  const rawLimit = Number(req.query.limit);
  const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 50 ? rawLimit : 12;

  const rows = database.prepare(`
    SELECT p.*,
           a.name AS album_name,
           u.display_name AS uploader_name,
           (SELECT COUNT(*) FROM photo_favorites pf WHERE pf.photo_id = p.id) AS favorite_count,
           (SELECT COUNT(*) FROM photo_favorites pf WHERE pf.photo_id = p.id AND pf.user_id = ?) AS is_favorite,
           (SELECT COUNT(*) FROM photo_comments pc WHERE pc.photo_id = p.id) AS comment_count
    FROM photo_items p
    JOIN photo_albums a ON a.id = p.album_id
    LEFT JOIN users u ON u.id = p.uploader_id
    ORDER BY p.created_at DESC, p.id DESC
    LIMIT ?
  `).all(userId ?? -1, limit) as RawPhotoRow[];

  const reactionsMap = fetchReactionsMap(database, rows.map((r) => r.id), userId);
  res.json({
    data: rows.map((r) => serializePhoto(r, userId, isAdmin, reactionsMap)),
  });
});

// --------------------------------------------------------
// List items in an album (supports numeric id, 'favorites', 'recent')
// --------------------------------------------------------

router.get('/albums/:albumId/items', validateRequest(), (req: AuthReq, res: HttpRes) => {
  const database = db.get();
  const userId = actorUserId(req);
  const isAdmin = isAdminRequest(req);
  const rawId = String(req.params.albumId || '');

  if (rawId === 'favorites') {
    const rows = database.prepare(`
      SELECT p.*,
             a.name AS album_name,
             u.display_name AS uploader_name,
             (SELECT COUNT(*) FROM photo_favorites pf WHERE pf.photo_id = p.id) AS favorite_count,
             (SELECT COUNT(*) FROM photo_favorites pf WHERE pf.photo_id = p.id AND pf.user_id = ?) AS is_favorite,
             (SELECT COUNT(*) FROM photo_comments pc WHERE pc.photo_id = p.id) AS comment_count
      FROM photo_items p
      JOIN photo_albums a ON a.id = p.album_id
      LEFT JOIN users u ON u.id = p.uploader_id
      WHERE EXISTS (SELECT 1 FROM photo_favorites pf WHERE pf.photo_id = p.id)
      ORDER BY p.created_at DESC, p.id DESC
    `).all(userId ?? -1) as RawPhotoRow[];

    const reactionsMap = fetchReactionsMap(database, rows.map((r) => r.id), userId);
    return res.json({
      data: rows.map((r) => serializePhoto(r, userId, isAdmin, reactionsMap)),
      meta: { virtual: 'favorites' },
    });
  }

  if (rawId === 'recent') {
    const rows = database.prepare(`
      SELECT p.*,
             a.name AS album_name,
             u.display_name AS uploader_name,
             (SELECT COUNT(*) FROM photo_favorites pf WHERE pf.photo_id = p.id) AS favorite_count,
             (SELECT COUNT(*) FROM photo_favorites pf WHERE pf.photo_id = p.id AND pf.user_id = ?) AS is_favorite,
             (SELECT COUNT(*) FROM photo_comments pc WHERE pc.photo_id = p.id) AS comment_count
      FROM photo_items p
      JOIN photo_albums a ON a.id = p.album_id
      LEFT JOIN users u ON u.id = p.uploader_id
      ORDER BY p.created_at DESC, p.id DESC
      LIMIT 100
    `).all(userId ?? -1) as RawPhotoRow[];

    const reactionsMap = fetchReactionsMap(database, rows.map((r) => r.id), userId);
    return res.json({
      data: rows.map((r) => serializePhoto(r, userId, isAdmin, reactionsMap)),
      meta: { virtual: 'recent' },
    });
  }

  const albumId = parsePositiveInt(rawId);
  if (!albumId) return res.status(400).json({ error: 'Invalid album id.' });

  const album = database.prepare(`
    SELECT a.*, u.display_name AS creator_name
    FROM photo_albums a
    LEFT JOIN users u ON u.id = a.created_by
    WHERE a.id = ?
  `).get(albumId) as { id: number; name: string; description: string; cover_photo_id: number | null; created_by: number | null; creator_name: string | null } | undefined;
  if (!album) return res.status(404).json({ error: 'Album not found.' });

  const rows = database.prepare(`
    SELECT p.*,
           u.display_name AS uploader_name,
           (SELECT COUNT(*) FROM photo_favorites pf WHERE pf.photo_id = p.id) AS favorite_count,
           (SELECT COUNT(*) FROM photo_favorites pf WHERE pf.photo_id = p.id AND pf.user_id = ?) AS is_favorite,
           (SELECT COUNT(*) FROM photo_comments pc WHERE pc.photo_id = p.id) AS comment_count
    FROM photo_items p
    LEFT JOIN users u ON u.id = p.uploader_id
    WHERE p.album_id = ?
    ORDER BY p.created_at DESC, p.id DESC
  `).all(userId ?? -1, albumId) as RawPhotoRow[];

  const reactionsMap = fetchReactionsMap(database, rows.map((r) => r.id), userId);
  const canManage = isAdmin || (userId !== null && album.created_by === userId);

  res.json({
    data: rows.map((r) => serializePhoto(r, userId, isAdmin, reactionsMap)),
    meta: {
      album: {
        ...album,
        can_manage: canManage,
      },
    },
  });
});

// --------------------------------------------------------
// Upload photo or short video (raw binary body)
// --------------------------------------------------------

function uploadBodyMiddleware(req: AuthReq, res: HttpRes, next: NextFn) {
  const maxBytes = getMaxPhotoFileBytes();
  const parser = express.raw({ type: '*/*', limit: maxBytes });
  parser(req, res, (err: unknown) => {
    if (err && typeof err === 'object' && 'type' in err && (err as { type?: string }).type === 'entity.too.large') {
      return res.status(413).json({
        error: `File exceeds the maximum upload size of ${Math.round(maxBytes / (1024 * 1024))} MB.`,
        reason: 'photo_file_too_large',
      });
    }
    next(err);
  });
}

router.post('/albums/:albumId/upload', validateRequest(), uploadBodyMiddleware, async (req: AuthReq, res: HttpRes, next: NextFn) => {
  const albumId = parsePositiveInt(req.params.albumId);
  if (!albumId) return res.status(400).json({ error: 'Invalid album id.' });

  const database = db.get();
  const album = database.prepare('SELECT id, cover_photo_id FROM photo_albums WHERE id = ?').get(albumId) as {
    id: number;
    cover_photo_id: number | null;
  } | undefined;
  if (!album) return res.status(404).json({ error: 'Album not found.' });

  const body: unknown = req.body;
  if (!Buffer.isBuffer(body) || body.length === 0) {
    return res.status(400).json({ error: 'Empty upload body.' });
  }

  const maxBytes = getMaxPhotoFileBytes();
  if (body.length > maxBytes) {
    return res.status(413).json({
      error: `File exceeds the maximum upload size of ${Math.round(maxBytes / (1024 * 1024))} MB.`,
      reason: 'photo_file_too_large',
    });
  }

  const declaredMime = String(req.headers['content-type'] || '');
  const sig = detectMediaSignature(body, declaredMime);
  if (!sig) {
    return res.status(415).json({
      error: 'Unsupported or invalid media file. Allowed formats: JPEG, PNG, WebP, GIF, HEIC, AVIF, MP4, MOV, WebM.',
      reason: 'unsupported_media_type',
    });
  }

  // Enforce household storage quota before writing to disk
  const usedBytes = getHouseholdUsedBytes(database);
  const quota = getPhotoStorageLimitMb(database);
  if (usedBytes + body.length > quota.limitBytes) {
    return res.status(413).json({
      error: `Household photo storage limit (${quota.limitMb} MB) reached.`,
      reason: 'photo_storage_quota_exceeded',
    });
  }

  const filename = safeDecodeHeader(req.headers['x-photo-filename'], 180) || `upload.${sig.ext}`;
  const caption = safeDecodeHeader(req.headers['x-photo-caption'], MAX_CAPTION);
  const hdrWidth = parsePositiveInt(req.headers['x-photo-width']);
  const hdrHeight = parsePositiveInt(req.headers['x-photo-height']);
  const hdrDurationRaw = Number(req.headers['x-photo-duration']);
  const durationSec = Number.isFinite(hdrDurationRaw) && hdrDurationRaw >= 0 && hdrDurationRaw <= 36000 ? hdrDurationRaw : null;

  const parsedDims = sig.mediaType === 'image' ? readImageDimensions(body, sig.mime) : null;
  const width = parsedDims?.width ?? hdrWidth ?? null;
  const height = parsedDims?.height ?? hdrHeight ?? null;

  const thumbResult = sig.mediaType === 'image' ? generateServerThumbnail(body, sig.mime, 400) : null;

  let storageKey: string | null = null;
  let thumbKey: string | null = null;
  try {
    storageKey = await savePhotoBinary('originals', sig.ext, body);
    if (thumbResult) {
      thumbKey = await savePhotoBinary('thumbs', thumbResult.ext, thumbResult.buffer);
    }
  } catch (err) {
    await deletePhotoBinary(storageKey).catch(() => {});
    await deletePhotoBinary(thumbKey).catch(() => {});
    return next(err);
  }

  const userId = actorUserId(req);
  const isAdmin = isAdminRequest(req);
  const thumbBytes = thumbResult ? thumbResult.buffer.length : 0;

  let createdId = 0;
  try {
    createdId = withTx(database, () => {
      const info = database.prepare(`
        INSERT INTO photo_items (
          album_id, uploader_id, media_type, mime_type, original_filename,
          storage_key, thumb_key, size_bytes, thumb_bytes,
          width, height, duration_sec, caption
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        albumId,
        userId,
        sig.mediaType,
        sig.mime,
        filename,
        storageKey,
        thumbKey,
        body.length,
        thumbBytes,
        width,
        height,
        durationSec,
        caption,
      );
      const id = Number(info.lastInsertRowid);
      database.prepare(`
        UPDATE photo_albums
        SET cover_photo_id = COALESCE(cover_photo_id, ?),
            updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
        WHERE id = ?
      `).run(id, albumId);
      return id;
    });
  } catch (err) {
    await deletePhotoBinary(storageKey).catch(() => {});
    await deletePhotoBinary(thumbKey).catch(() => {});
    return next(err);
  }

  const row = database.prepare(`
    SELECT p.*, u.display_name AS uploader_name,
           0 AS favorite_count, 0 AS is_favorite, 0 AS comment_count
    FROM photo_items p
    LEFT JOIN users u ON u.id = p.uploader_id
    WHERE p.id = ?
  `).get(createdId) as RawPhotoRow;

  res.status(201).json({
    data: serializePhoto(row, userId, isAdmin, new Map()),
  });
});

// Optional client-generated thumbnail (e.g. video poster frame or canvas-resized JPEG)
router.put(
  '/:id/thumbnail', validateRequest(),
  express.raw({ type: '*/*', limit: MAX_THUMB_BYTES }),
  async (req: AuthReq, res: HttpRes) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid photo id.' });

    const database = db.get();
    const item = database.prepare('SELECT id, uploader_id, thumb_key FROM photo_items WHERE id = ?').get(id) as {
      id: number;
      uploader_id: number | null;
      thumb_key: string | null;
    } | undefined;
    if (!item) return res.status(404).json({ error: 'Photo not found.' });

    const userId = actorUserId(req);
    if (!isAdminRequest(req) && item.uploader_id !== userId) {
      return res.status(403).json({ error: 'Only the uploader or an admin can update the thumbnail.', reason: 'not_photo_owner' });
    }

    const body: unknown = req.body;
    if (!Buffer.isBuffer(body) || body.length === 0 || body.length > MAX_THUMB_BYTES) {
      return res.status(400).json({ error: 'Invalid thumbnail payload.' });
    }

    const sig = detectMediaSignature(body, String(req.headers['content-type'] || ''));
    if (!sig || !ALLOWED_THUMB_MIMES.has(sig.mime)) {
      return res.status(415).json({ error: 'Thumbnail must be a JPEG, PNG, or WebP image.' });
    }

    const newThumbKey = await savePhotoBinary('thumbs', sig.ext, body);
    const oldThumbKey = item.thumb_key;
    database.prepare(`
      UPDATE photo_items
      SET thumb_key = ?, thumb_bytes = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
      WHERE id = ?
    `).run(newThumbKey, body.length, id);

    if (oldThumbKey) {
      await deletePhotoBinary(oldThumbKey).catch(() => {});
    }

    res.json({ data: { id, thumb_url: `/api/v1/photos/${id}/thumb`, thumb_bytes: body.length } });
  },
);

// --------------------------------------------------------
// Admin storage usage & quota
// --------------------------------------------------------

router.get('/storage', validateRequest(), requireAdmin, (_req: AuthReq, res: HttpRes) => {
  const database = db.get();
  const members = database.prepare(`
    SELECT
      u.id AS user_id,
      u.display_name,
      u.role,
      u.family_role,
      COUNT(p.id) AS item_count,
      COALESCE(SUM(CASE WHEN p.media_type = 'image' THEN 1 ELSE 0 END), 0) AS photo_count,
      COALESCE(SUM(CASE WHEN p.media_type = 'video' THEN 1 ELSE 0 END), 0) AS video_count,
      COALESCE(SUM(p.size_bytes + p.thumb_bytes), 0) AS total_bytes
    FROM users u
    LEFT JOIN photo_items p ON p.uploader_id = u.id
    WHERE ${householdMemberSql('u')}
    GROUP BY u.id
    ORDER BY total_bytes DESC, u.id ASC
  `).all() as Array<{
    user_id: number;
    display_name: string;
    role: string;
    family_role: string | null;
    item_count: number;
    photo_count: number;
    video_count: number;
    total_bytes: number;
  }>;

  const orphanedRow = database.prepare(`
    SELECT COUNT(*) AS item_count, COALESCE(SUM(size_bytes + thumb_bytes), 0) AS total_bytes
    FROM photo_items WHERE uploader_id IS NULL
  `).get() as { item_count?: number; total_bytes?: number } | undefined;

  const usedBytes = getHouseholdUsedBytes(database);
  const quota = getPhotoStorageLimitMb(database);

  res.json({
    data: {
      used_bytes: usedBytes,
      limit_bytes: quota.limitBytes,
      limit_mb: quota.limitMb,
      env_locked: quota.envLocked,
      percent_used: quota.limitBytes > 0 ? Math.min(100, Math.round((usedBytes / quota.limitBytes) * 1000) / 10) : 0,
      members: members.map((m) => ({
        ...m,
        item_count: Number(m.item_count || 0),
        photo_count: Number(m.photo_count || 0),
        video_count: Number(m.video_count || 0),
        total_bytes: Number(m.total_bytes || 0),
      })),
      unattributed: {
        item_count: Number(orphanedRow?.item_count || 0),
        total_bytes: Number(orphanedRow?.total_bytes || 0),
      },
    },
  });
});

router.put('/storage/limit', validateRequest(), requireAdmin, (req: AuthReq, res: HttpRes) => {
  const database = db.get();
  const current = getPhotoStorageLimitMb(database);
  if (current.envLocked) {
    return res.status(409).json({
      error: 'Photo storage limit is controlled by the PHOTO_STORAGE_LIMIT_MB environment variable.',
      reason: 'env_locked',
    });
  }
  const limitMb = Number((req.body as Record<string, unknown>)?.limit_mb);
  if (!Number.isFinite(limitMb) || limitMb < MIN_STORAGE_LIMIT_MB || limitMb > MAX_STORAGE_LIMIT_MB) {
    return res.status(400).json({
      error: `limit_mb must be between ${MIN_STORAGE_LIMIT_MB} and ${MAX_STORAGE_LIMIT_MB}.`,
    });
  }
  const saved = setPhotoStorageLimitMb(database, limitMb);
  res.json({
    data: {
      limit_mb: saved,
      limit_bytes: saved * 1024 * 1024,
    },
  });
});

// --------------------------------------------------------
// Single item detail, update, delete, binary streaming
// --------------------------------------------------------

router.get('/:id', validateRequest(), (req: AuthReq, res: HttpRes) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid photo id.' });

  const database = db.get();
  const userId = actorUserId(req);
  const isAdmin = isAdminRequest(req);

  const row = database.prepare(`
    SELECT p.*,
           a.name AS album_name,
           u.display_name AS uploader_name,
           (SELECT COUNT(*) FROM photo_favorites pf WHERE pf.photo_id = p.id) AS favorite_count,
           (SELECT COUNT(*) FROM photo_favorites pf WHERE pf.photo_id = p.id AND pf.user_id = ?) AS is_favorite,
           (SELECT COUNT(*) FROM photo_comments pc WHERE pc.photo_id = p.id) AS comment_count
    FROM photo_items p
    JOIN photo_albums a ON a.id = p.album_id
    LEFT JOIN users u ON u.id = p.uploader_id
    WHERE p.id = ?
  `).get(userId ?? -1, id) as RawPhotoRow | undefined;

  if (!row) return res.status(404).json({ error: 'Photo not found.' });

  const reactionsMap = fetchReactionsMap(database, [id], userId);
  const comments = database.prepare(`
    SELECT c.id, c.photo_id, c.user_id, c.body, c.created_at,
           u.display_name AS author_name
    FROM photo_comments c
    LEFT JOIN users u ON u.id = c.user_id
    WHERE c.photo_id = ?
    ORDER BY c.created_at ASC, c.id ASC
  `).all(id) as Array<{
    id: number;
    photo_id: number;
    user_id: number | null;
    body: string;
    created_at: string;
    author_name: string | null;
  }>;

  res.json({
    data: {
      ...serializePhoto(row, userId, isAdmin, reactionsMap),
      comments: comments.map((c) => ({
        ...c,
        author_name: c.author_name || 'Family member',
        can_delete: isAdmin || (userId !== null && c.user_id === userId),
      })),
    },
  });
});

router.patch('/:id', validateRequest(), (req: AuthReq, res: HttpRes) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid photo id.' });

  const database = db.get();
  const item = database.prepare('SELECT id, album_id, uploader_id, caption FROM photo_items WHERE id = ?').get(id) as {
    id: number;
    album_id: number;
    uploader_id: number | null;
    caption: string;
  } | undefined;
  if (!item) return res.status(404).json({ error: 'Photo not found.' });

  const userId = actorUserId(req);
  const isAdmin = isAdminRequest(req);
  if (!isAdmin && item.uploader_id !== userId) {
    return res.status(403).json({ error: 'Only the uploader or an admin can edit this item.', reason: 'not_photo_owner' });
  }

  let nextCaption = item.caption;
  let nextAlbumId = item.album_id;

  if ((req.body as Record<string, unknown>)?.caption !== undefined) {
    const trimmed = typeof req.body.caption === 'string' ? req.body.caption.trim() : '';
    if (trimmed.length > MAX_CAPTION) {
      return res.status(400).json({ error: `Caption must be at most ${MAX_CAPTION} characters.` });
    }
    nextCaption = trimmed;
  }

  if ((req.body as Record<string, unknown>)?.album_id !== undefined) {
    const targetAlbumId = parsePositiveInt(req.body.album_id);
    if (!targetAlbumId) return res.status(400).json({ error: 'Invalid target album_id.' });
    const targetAlbum = database.prepare('SELECT id FROM photo_albums WHERE id = ?').get(targetAlbumId);
    if (!targetAlbum) return res.status(404).json({ error: 'Target album not found.' });
    nextAlbumId = targetAlbumId;
  }

  database.prepare(`
    UPDATE photo_items
    SET caption = ?, album_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
    WHERE id = ?
  `).run(nextCaption, nextAlbumId, id);

  res.json({ data: { id, caption: nextCaption, album_id: nextAlbumId } });
});

router.delete('/:id', validateRequest(), async (req: AuthReq, res: HttpRes) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid photo id.' });

  const database = db.get();
  const item = database.prepare('SELECT id, album_id, uploader_id, storage_key, thumb_key FROM photo_items WHERE id = ?').get(id) as {
    id: number;
    album_id: number;
    uploader_id: number | null;
    storage_key: string;
    thumb_key: string | null;
  } | undefined;
  if (!item) return res.status(404).json({ error: 'Photo not found.' });

  const userId = actorUserId(req);
  const isAdmin = isAdminRequest(req);
  if (!isAdmin && item.uploader_id !== userId) {
    return res.status(403).json({ error: 'Only the uploader or an admin can delete this item.', reason: 'not_photo_owner' });
  }

  withTx(database, () => {
    database.prepare('UPDATE photo_albums SET cover_photo_id = NULL WHERE cover_photo_id = ?').run(id);
    database.prepare('DELETE FROM photo_items WHERE id = ?').run(id);
  });

  try {
    await deletePhotoBinary(item.storage_key);
    await deletePhotoBinary(item.thumb_key);
  } catch (err) {
    log.warn('Failed to unlink photo binary on delete', { id, err: String(err) });
  }

  res.json({ data: { deleted: true, id } });
});

function streamPhotoFile(
  req: AuthReq,
  res: HttpRes,
  storageKey: string,
  mimeType: string,
  downloadFilename?: string,
) {
  const info = statPhotoBinarySync(storageKey);
  if (!info) return res.status(404).json({ error: 'Media file not found on disk.' });

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.setHeader('Content-Type', mimeType);
  res.setHeader('Accept-Ranges', 'bytes');

  if (downloadFilename) {
    res.setHeader('Content-Disposition', `attachment; filename="${downloadFilename}"`);
  } else {
    res.setHeader('Content-Disposition', 'inline');
  }

  const range = typeof req.headers.range === 'string' ? req.headers.range : '';
  if (range && !downloadFilename) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (match) {
      const start = match[1] ? Number.parseInt(match[1], 10) : 0;
      const end = match[2] ? Math.min(Number.parseInt(match[2], 10), info.size - 1) : info.size - 1;
      if (Number.isFinite(start) && Number.isFinite(end) && start <= end && start < info.size) {
        const chunkSize = end - start + 1;
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${info.size}`);
        res.setHeader('Content-Length', String(chunkSize));
        return fs.createReadStream(info.path, { start, end }).pipe(res as unknown as NodeJS.WritableStream);
      }
      res.status(416);
      res.setHeader('Content-Range', `bytes */${info.size}`);
      return res.end();
    }
  }

  res.setHeader('Content-Length', String(info.size));
  return fs.createReadStream(info.path).pipe(res as unknown as NodeJS.WritableStream);
}

router.get('/:id/file', validateRequest(), (req: AuthReq, res: HttpRes) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid photo id.' });
  const item = db.get().prepare('SELECT storage_key, mime_type FROM photo_items WHERE id = ?').get(id) as {
    storage_key: string;
    mime_type: string;
  } | undefined;
  if (!item) return res.status(404).json({ error: 'Photo not found.' });
  streamPhotoFile(req, res, item.storage_key, item.mime_type);
});

router.get('/:id/thumb', validateRequest(), (req: AuthReq, res: HttpRes) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid photo id.' });
  const item = db.get().prepare('SELECT storage_key, thumb_key, mime_type, media_type FROM photo_items WHERE id = ?').get(id) as {
    storage_key: string;
    thumb_key: string | null;
    mime_type: string;
    media_type: 'image' | 'video';
  } | undefined;
  if (!item) return res.status(404).json({ error: 'Photo not found.' });

  if (item.thumb_key) {
    const ext = path.extname(item.thumb_key).toLowerCase();
    const thumbMime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    return streamPhotoFile(req, res, item.thumb_key, thumbMime);
  }
  if (item.media_type === 'image') {
    return streamPhotoFile(req, res, item.storage_key, item.mime_type);
  }
  // Video with no thumbnail yet: return a lightweight SVG placeholder
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300"><rect width="400" height="300" fill="#1e293b"/><circle cx="200" cy="150" r="42" fill="rgba(255,255,255,0.18)"/><polygon points="188,130 226,150 188,170" fill="#ffffff"/></svg>';
  res.setHeader('Content-Type', 'image/svg+xml');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, max-age=300');
  return res.end(svg);
});

router.get('/:id/download', validateRequest(), (req: AuthReq, res: HttpRes) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid photo id.' });
  const item = db.get().prepare('SELECT storage_key, mime_type, original_filename FROM photo_items WHERE id = ?').get(id) as {
    storage_key: string;
    mime_type: string;
    original_filename: string;
  } | undefined;
  if (!item) return res.status(404).json({ error: 'Photo not found.' });
  const fallbackExt = path.extname(item.storage_key).replace('.', '') || 'bin';
  const filename = sanitizeDownloadFilename(item.original_filename, fallbackExt);
  streamPhotoFile(req, res, item.storage_key, item.mime_type, filename);
});

// --------------------------------------------------------
// Favorites, Reactions, Comments
// --------------------------------------------------------

router.post('/:id/favorite', validateRequest(), (req: AuthReq, res: HttpRes) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid photo id.' });
  const userId = actorUserId(req);
  if (!userId) return res.status(403).json({ error: 'User account required.', reason: 'user_account_required' });

  const database = db.get();
  const exists = database.prepare('SELECT id FROM photo_items WHERE id = ?').get(id);
  if (!exists) return res.status(404).json({ error: 'Photo not found.' });

  const existing = database.prepare('SELECT 1 FROM photo_favorites WHERE photo_id = ? AND user_id = ?').get(id, userId);
  let favorited: boolean;
  if (existing) {
    database.prepare('DELETE FROM photo_favorites WHERE photo_id = ? AND user_id = ?').run(id, userId);
    favorited = false;
  } else {
    database.prepare('INSERT INTO photo_favorites (photo_id, user_id) VALUES (?, ?)').run(id, userId);
    favorited = true;
  }
  const cnt = database.prepare('SELECT COUNT(*) AS cnt FROM photo_favorites WHERE photo_id = ?').get(id) as { cnt?: number };
  res.json({ data: { photo_id: id, favorited, favorite_count: Number(cnt?.cnt || 0) } });
});

router.post('/:id/reactions', validateRequest(), (req: AuthReq, res: HttpRes) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid photo id.' });
  const userId = actorUserId(req);
  if (!userId) return res.status(403).json({ error: 'User account required.', reason: 'user_account_required' });

  const emoji = typeof req.body?.emoji === 'string' ? (req.body.emoji as string).trim() : '';
  if (!emoji || emoji.length > MAX_EMOJI_LEN) {
    return res.status(400).json({ error: 'A valid emoji reaction is required.' });
  }

  const database = db.get();
  const exists = database.prepare('SELECT id FROM photo_items WHERE id = ?').get(id);
  if (!exists) return res.status(404).json({ error: 'Photo not found.' });

  const existing = database.prepare('SELECT 1 FROM photo_reactions WHERE photo_id = ? AND user_id = ? AND emoji = ?').get(id, userId, emoji);
  let reacted: boolean;
  if (existing) {
    database.prepare('DELETE FROM photo_reactions WHERE photo_id = ? AND user_id = ? AND emoji = ?').run(id, userId, emoji);
    reacted = false;
  } else {
    database.prepare('INSERT INTO photo_reactions (photo_id, user_id, emoji) VALUES (?, ?, ?)').run(id, userId, emoji);
    reacted = true;
  }

  const map = fetchReactionsMap(database, [id], userId);
  res.json({ data: { photo_id: id, emoji, reacted, reactions: map.get(id) || [] } });
});

router.get('/:id/comments', validateRequest(), (req: AuthReq, res: HttpRes) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid photo id.' });

  const database = db.get();
  const exists = database.prepare('SELECT id FROM photo_items WHERE id = ?').get(id);
  if (!exists) return res.status(404).json({ error: 'Photo not found.' });

  const userId = actorUserId(req);
  const isAdmin = isAdminRequest(req);
  const rows = database.prepare(`
    SELECT c.id, c.photo_id, c.user_id, c.body, c.created_at,
           u.display_name AS author_name
    FROM photo_comments c
    LEFT JOIN users u ON u.id = c.user_id
    WHERE c.photo_id = ?
    ORDER BY c.created_at ASC, c.id ASC
  `).all(id) as Array<{
    id: number;
    photo_id: number;
    user_id: number | null;
    body: string;
    created_at: string;
    author_name: string | null;
  }>;

  res.json({
    data: rows.map((c) => ({
      ...c,
      author_name: c.author_name || 'Family member',
      can_delete: isAdmin || (userId !== null && c.user_id === userId),
    })),
  });
});

router.post('/:id/comments', validateRequest(), (req: AuthReq, res: HttpRes) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid photo id.' });
  const userId = actorUserId(req);
  if (!userId) return res.status(403).json({ error: 'User account required.', reason: 'user_account_required' });

  const body = typeof req.body?.body === 'string' ? (req.body.body as string).trim() : '';
  if (!body) return res.status(400).json({ error: 'Comment text is required.' });
  if (body.length > MAX_COMMENT) {
    return res.status(400).json({ error: `Comment must be at most ${MAX_COMMENT} characters.` });
  }

  const database = db.get();
  const exists = database.prepare('SELECT id FROM photo_items WHERE id = ?').get(id);
  if (!exists) return res.status(404).json({ error: 'Photo not found.' });

  const info = database.prepare(`
    INSERT INTO photo_comments (photo_id, user_id, body)
    VALUES (?, ?, ?)
  `).run(id, userId, body);

  const row = database.prepare(`
    SELECT c.id, c.photo_id, c.user_id, c.body, c.created_at,
           u.display_name AS author_name
    FROM photo_comments c
    LEFT JOIN users u ON u.id = c.user_id
    WHERE c.id = ?
  `).get(info.lastInsertRowid) as {
    id: number;
    photo_id: number;
    user_id: number | null;
    body: string;
    created_at: string;
    author_name: string | null;
  };

  res.status(201).json({
    data: {
      ...row,
      author_name: row.author_name || 'Family member',
      can_delete: true,
    },
  });
});

router.delete('/:id/comments/:commentId', validateRequest(), (req: AuthReq, res: HttpRes) => {
  const id = parsePositiveInt(req.params.id);
  const commentId = parsePositiveInt(req.params.commentId);
  if (!id || !commentId) return res.status(400).json({ error: 'Invalid id.' });

  const database = db.get();
  const comment = database.prepare('SELECT id, user_id FROM photo_comments WHERE id = ? AND photo_id = ?').get(commentId, id) as {
    id: number;
    user_id: number | null;
  } | undefined;
  if (!comment) return res.status(404).json({ error: 'Comment not found.' });

  const userId = actorUserId(req);
  if (!isAdminRequest(req) && comment.user_id !== userId) {
    return res.status(403).json({ error: 'Only the comment author or an admin can delete this comment.', reason: 'not_comment_author' });
  }

  database.prepare('DELETE FROM photo_comments WHERE id = ?').run(commentId);
  res.json({ data: { deleted: true, id: commentId } });
});

export default router;
