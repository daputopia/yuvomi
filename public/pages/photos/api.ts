import { api } from '/api.js';
import type { PhotoAlbum, PhotoComment, PhotoItem, PhotoReaction, PhotoStorageReport, PhotosAlbumsMeta } from './types.ts';

function readCsrfCookie(): string {
  return document.cookie
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith('csrf-token='))
    ?.slice('csrf-token='.length) ?? '';
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 10 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}

export function formatDuration(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec) || sec <= 0) return '';
  const total = Math.round(sec);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export async function listAlbums(): Promise<{ data: PhotoAlbum[]; meta: PhotosAlbumsMeta }> {
  return api.get('/photos/albums');
}

export async function createAlbum(name: string, description = ''): Promise<{ data: PhotoAlbum }> {
  return api.post('/photos/albums', { name, description });
}

export async function updateAlbum(
  albumId: number,
  patch: { name?: string; description?: string; cover_photo_id?: number | null },
): Promise<{ data: PhotoAlbum }> {
  return api.patch(`/photos/albums/${albumId}`, patch);
}

export async function deleteAlbum(albumId: number): Promise<void> {
  await api.delete(`/photos/albums/${albumId}`);
}

export async function listAlbumItems(albumId: number | 'favorites' | 'recent'): Promise<{
  data: PhotoItem[];
  meta?: { album?: PhotoAlbum; virtual?: string };
}> {
  return api.get(`/photos/albums/${albumId}/items`);
}

export async function getPhotoDetail(photoId: number): Promise<{ data: PhotoItem }> {
  return api.get(`/photos/${photoId}`);
}

export async function updatePhoto(photoId: number, patch: { caption?: string; album_id?: number }): Promise<void> {
  await api.patch(`/photos/${photoId}`, patch);
}

export async function deletePhoto(photoId: number): Promise<void> {
  await api.delete(`/photos/${photoId}`);
}

export async function toggleFavorite(photoId: number): Promise<{ data: { favorited: boolean; favorite_count: number } }> {
  return api.post(`/photos/${photoId}/favorite`, {});
}

export async function toggleReaction(photoId: number, emoji: string): Promise<{ data: { reactions: PhotoReaction[] } }> {
  return api.post(`/photos/${photoId}/reactions`, { emoji });
}

export async function addComment(photoId: number, body: string): Promise<{ data: PhotoComment }> {
  return api.post(`/photos/${photoId}/comments`, { body });
}

export async function deleteComment(photoId: number, commentId: number): Promise<void> {
  await api.delete(`/photos/${photoId}/comments/${commentId}`);
}

export async function getStorageReport(): Promise<{ data: PhotoStorageReport }> {
  return api.get('/photos/storage');
}

export async function updateStorageLimit(limitMb: number): Promise<{ data: { limit_mb: number; limit_bytes: number } }> {
  return api.put('/photos/storage/limit', { limit_mb: limitMb });
}

async function renderCanvasThumbnail(file: File): Promise<{
  blob: Blob | null;
  width: number | null;
  height: number | null;
  duration: number | null;
}> {
  const maxEdge = 400;
  const url = URL.createObjectURL(file);
  try {
    if (file.type.startsWith('image/')) {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Image decode failed'));
        el.src = url;
      });
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      const scale = Math.min(1, maxEdge / Math.max(w || 1, h || 1));
      const tw = Math.max(1, Math.round(w * scale));
      const th = Math.max(1, Math.round(h * scale));
      const canvas = document.createElement('canvas');
      canvas.width = tw;
      canvas.height = th;
      const ctx = canvas.getContext('2d');
      ctx?.drawImage(img, 0, 0, tw, th);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.8));
      return { blob, width: w || null, height: h || null, duration: null };
    }

    if (file.type.startsWith('video/')) {
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.preload = 'metadata';
      video.src = url;
      await new Promise<void>((resolve, reject) => {
        video.onloadeddata = () => resolve();
        video.onerror = () => reject(new Error('Video decode failed'));
      });
      const w = video.videoWidth || 400;
      const h = video.videoHeight || 300;
      const duration = Number.isFinite(video.duration) ? video.duration : null;
      const scale = Math.min(1, maxEdge / Math.max(w, h));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      const ctx = canvas.getContext('2d');
      ctx?.drawImage(video, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.78));
      return { blob, width: w, height: h, duration };
    }
  } catch {
    // Non-fatal: server will still accept upload and generate server-side thumbnail where supported
  } finally {
    URL.revokeObjectURL(url);
  }
  return { blob: null, width: null, height: null, duration: null };
}

export async function uploadPhotoFile(albumId: number, file: File, caption = ''): Promise<PhotoItem> {
  const thumbInfo = await renderCanvasThumbnail(file);
  const csrf = readCsrfCookie();
  const headers: Record<string, string> = {
    'Content-Type': file.type || 'application/octet-stream',
    'X-Photo-Filename': encodeURIComponent(file.name || 'photo'),
    'X-Photo-Caption': encodeURIComponent(caption),
  };
  if (csrf) headers['X-CSRF-Token'] = csrf;
  if (thumbInfo.width) headers['X-Photo-Width'] = String(thumbInfo.width);
  if (thumbInfo.height) headers['X-Photo-Height'] = String(thumbInfo.height);
  if (thumbInfo.duration !== null) headers['X-Photo-Duration'] = String(Math.round(thumbInfo.duration * 10) / 10);

  const res = await fetch(`/api/v1/photos/albums/${albumId}/upload`, {
    method: 'POST',
    credentials: 'same-origin',
    headers,
    body: file,
  });

  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(payload?.error || `Upload failed (${res.status})`);
  }

  const created = payload.data as PhotoItem;

  // If server did not generate a thumbnail (e.g. video or JPEG without EXIF thumb), upload canvas thumbnail
  if (!created.has_thumb && thumbInfo.blob) {
    const thumbHeaders: Record<string, string> = { 'Content-Type': thumbInfo.blob.type || 'image/jpeg' };
    if (csrf) thumbHeaders['X-CSRF-Token'] = csrf;
    await fetch(`/api/v1/photos/${created.id}/thumbnail`, {
      method: 'PUT',
      credentials: 'same-origin',
      headers: thumbHeaders,
      body: thumbInfo.blob,
    }).catch(() => {});
  }

  return created;
}
