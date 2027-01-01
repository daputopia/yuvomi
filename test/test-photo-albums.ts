/**
 * Test: Shared Family Photo Albums (unit + two-user HTTP integration)
 * Run: node --test test/test-photo-albums.ts
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import {
  detectMediaSignature,
  generateServerThumbnail,
  readImageDimensions,
} from '../server/services/photo-thumbnails.ts';

function makePng(width: number, height: number, r = 40, g = 140, b = 220): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const out = Buffer.allocUnsafe(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const stride = width * 4;
  const raw = Buffer.allocUnsafe(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    const row = y * (stride + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const p = row + 1 + x * 4;
      raw[p] = (r + x) & 0xff; raw[p + 1] = (g + y) & 0xff; raw[p + 2] = b; raw[p + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeMinimalMp4(): Buffer {
  return Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31]),
    Buffer.from([0x00, 0x00, 0x00, 0x10, 0x6d, 0x64, 0x61, 0x74, 1, 2, 3, 4, 5, 6, 7, 8]),
  ]);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as AddressInfo;
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

interface ReqOpts {
  method?: string;
  json?: unknown;
  body?: BodyInit;
  headers?: Record<string, string>;
}

interface HttpClient {
  req(urlPath: string, opts?: ReqOpts): Promise<Response>;
}

function makeClient(base: string): HttpClient {
  const cookies = new Map<string, string>();
  const absorb = (res: Response) => {
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const raw of setCookies) {
      const [pair] = raw.split(';');
      const eq = pair.indexOf('=');
      if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  };
  return {
    async req(urlPath: string, { method = 'GET', json, body, headers = {} }: ReqOpts = {}) {
      const h: Record<string, string> = { ...headers };
      const ck = [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
      if (ck) h.Cookie = ck;
      const csrf = cookies.get('csrf-token') || '';
      if (method !== 'GET' && method !== 'HEAD' && csrf) h['X-CSRF-Token'] = csrf;
      let reqBody: BodyInit | undefined = body;
      if (json !== undefined) {
        h['Content-Type'] = 'application/json';
        reqBody = JSON.stringify(json);
      }
      const res = await fetch(`${base}${urlPath}`, { method, headers: h, body: reqBody });
      absorb(res);
      return res;
    },
  };
}

async function startTestServer() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yuvomi-photos-e2e-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DB_PATH: path.join(tmpDir, 'test.db'),
      PHOTO_STORAGE_DIR: path.join(tmpDir, 'photos'),
      PHOTO_STORAGE_LIMIT_MB: '',
      LOG_LEVEL: 'error',
      NODE_ENV: 'test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d: Buffer) => { logs += d.toString(); });
  child.stderr.on('data', (d: Buffer) => { logs += d.toString(); });
  let ready = false;
  for (let i = 0; i < 60; i += 1) {
    try { if ((await fetch(`${base}/health`)).ok) { ready = true; break; } } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(ready, `Server failed to start. Logs:\n${logs}`);
  return {
    base,
    async stop() {
      child.kill('SIGTERM');
      await new Promise((r) => child.once('exit', r));
      await fs.rm(tmpDir, { recursive: true, force: true });
    },
  };
}

async function setupUsers(base: string) {
  const admin = makeClient(base);
  const kid = makeClient(base);
  const s = await admin.req('/api/v1/auth/setup', {
    method: 'POST',
    json: { username: 'david', display_name: 'David', password: 'TestPassword123!', family_role: 'dad' },
  });
  assert.equal(s.status, 201);
  assert.equal((await admin.req('/api/v1/auth/login', { method: 'POST', json: { username: 'david', password: 'TestPassword123!' } })).status, 200);
  const u = await admin.req('/api/v1/auth/users', {
    method: 'POST',
    json: { username: 'lucia', display_name: 'Lucia', password: 'KidPassword123!', role: 'member', family_role: 'child' },
  });
  assert.equal(u.status, 201);
  assert.equal((await kid.req('/api/v1/auth/login', { method: 'POST', json: { username: 'lucia', password: 'KidPassword123!' } })).status, 200);
  return { admin, kid };
}

interface PhotoDto { id: number; has_thumb: boolean; width: number | null; }

async function verifyUploadsAndPermissions(admin: HttpClient, kid: HttpClient, albumId: number) {
  const kidUpload = await kid.req(`/api/v1/photos/albums/${albumId}/upload`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'X-Photo-Filename': encodeURIComponent('dance-recital.png'), 'X-Photo-Caption': encodeURIComponent('Lucia recital!') },
    body: new Uint8Array(makePng(640, 480, 90, 180, 120)),
  });
  assert.equal(kidUpload.status, 201);
  const kidPhoto = ((await kidUpload.json()) as { data: PhotoDto }).data;
  assert.equal(kidPhoto.has_thumb, true);
  assert.equal(kidPhoto.width, 640);

  const thumbBuf = Buffer.from(await (await admin.req(`/api/v1/photos/${kidPhoto.id}/thumb`)).arrayBuffer());
  assert.deepEqual(readImageDimensions(thumbBuf, 'image/png'), { width: 400, height: 300 });

  const dlRes = await admin.req(`/api/v1/photos/${kidPhoto.id}/download`);
  assert.match(dlRes.headers.get('content-disposition') || '', /attachment; filename="dance-recital\.png"/);

  const bad = await kid.req(`/api/v1/photos/albums/${albumId}/upload`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'X-Photo-Filename': 'evil.png' },
    body: '<html><script>alert(1)</script></html>',
  });
  assert.equal(bad.status, 415);

  const vidRes = await kid.req(`/api/v1/photos/albums/${albumId}/upload`, {
    method: 'POST',
    headers: { 'Content-Type': 'video/mp4', 'X-Photo-Filename': 'clip.mp4', 'X-Photo-Duration': '4.5' },
    body: new Uint8Array(makeMinimalMp4()),
  });
  assert.equal(vidRes.status, 201);
  const kidVideo = ((await vidRes.json()) as { data: PhotoDto }).data;
  const rangeRes = await admin.req(`/api/v1/photos/${kidVideo.id}/file`, { headers: { Range: 'bytes=0-15' } });
  assert.equal(rangeRes.status, 206);
  assert.equal((await rangeRes.arrayBuffer()).byteLength, 16);

  const adminUp = await admin.req(`/api/v1/photos/albums/${albumId}/upload`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'X-Photo-Filename': 'dad.png' },
    body: new Uint8Array(makePng(200, 200, 200, 80, 60)),
  });
  assert.equal(adminUp.status, 201);
  const adminPhoto = ((await adminUp.json()) as { data: PhotoDto }).data;

  assert.equal((await kid.req(`/api/v1/photos/${adminPhoto.id}`, { method: 'DELETE' })).status, 403);
  assert.equal((await kid.req(`/api/v1/photos/${adminPhoto.id}`, { method: 'PATCH', json: { caption: 'nope' } })).status, 403);
  return { kidPhoto, adminPhoto };
}

async function verifySocialAndStorage(admin: HttpClient, kid: HttpClient, albumId: number, kidPhoto: PhotoDto, adminPhoto: PhotoDto) {
  const favRes = await kid.req(`/api/v1/photos/${adminPhoto.id}/favorite`, { method: 'POST', json: {} });
  assert.equal(((await favRes.json()) as { data: { favorited: boolean } }).data.favorited, true);
  assert.equal(((await (await admin.req('/api/v1/photos/albums/favorites/items')).json()) as { data: unknown[] }).data.length, 1);

  const react = await kid.req(`/api/v1/photos/${adminPhoto.id}/reactions`, { method: 'POST', json: { emoji: '❤️' } });
  assert.equal(((await react.json()) as { data: { reactions: Array<{ count: number }> } }).data.reactions[0].count, 1);

  const cRes = await kid.req(`/api/v1/photos/${adminPhoto.id}/comments`, { method: 'POST', json: { body: 'Awesome pic Dad!' } });
  assert.equal(cRes.status, 201);
  const cid = ((await cRes.json()) as { data: { id: number } }).data.id;
  assert.equal((await kid.req(`/api/v1/photos/${adminPhoto.id}/comments/${cid}`, { method: 'DELETE' })).status, 200);

  assert.equal(((await (await kid.req('/api/v1/photos/recent?limit=5')).json()) as { data: unknown[] }).data.length, 3);
  assert.equal((await kid.req('/api/v1/photos/storage')).status, 403);

  const st = ((await (await admin.req('/api/v1/photos/storage')).json()) as { data: { members: Array<{ display_name: string; video_count: number }> } }).data;
  assert.equal(st.members.length, 2);
  assert.equal(st.members.find((m) => m.display_name === 'Lucia')?.video_count, 1);
  assert.equal(((await (await admin.req('/api/v1/photos/storage/limit', { method: 'PUT', json: { limit_mb: 512 } })).json()) as { data: { limit_mb: number } }).data.limit_mb, 512);

  assert.equal((await admin.req(`/api/v1/photos/albums/${albumId}`, { method: 'PATCH', json: { cover_photo_id: adminPhoto.id } })).status, 200);
  assert.equal((await admin.req(`/api/v1/photos/${kidPhoto.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await admin.req(`/api/v1/photos/albums/${albumId}`, { method: 'DELETE' })).status, 200);
}

describe('photo-thumbnails unit tests', () => {
  test('detectMediaSignature recognizes PNG, MP4 and rejects disguised HTML', () => {
    assert.deepEqual(detectMediaSignature(makePng(32, 24), 'image/png'), { mime: 'image/png', mediaType: 'image', ext: 'png' });
    assert.deepEqual(detectMediaSignature(makeMinimalMp4(), 'video/mp4'), { mime: 'video/mp4', mediaType: 'video', ext: 'mp4' });
    assert.equal(detectMediaSignature(Buffer.from('<html><script>alert(1)</script></html>'), 'image/png'), null);
  });

  test('generateServerThumbnail downscales a large PNG to <= 400px', () => {
    const thumb = generateServerThumbnail(makePng(800, 600), 'image/png', 400);
    assert.ok(thumb);
    assert.deepEqual(readImageDimensions(thumb.buffer, 'image/png'), { width: 400, height: 300 });
  });
});

describe('photo albums two-user HTTP integration', () => {
  test('admin (David) and child (Lucia) end-to-end photo album workflow', async () => {
    const srv = await startTestServer();
    try {
      const { admin, kid } = await setupUsers(srv.base);
      const created = await admin.req('/api/v1/photos/albums', { method: 'POST', json: { name: 'Summer 2026', description: 'Family trips' } });
      assert.equal(created.status, 201);
      const albumId = ((await created.json()) as { data: { id: number } }).data.id;
      assert.equal((await admin.req(`/api/v1/photos/albums/${albumId}`, { method: 'PATCH', json: { name: 'Summer 2026 Memories' } })).status, 200);
      assert.equal((await kid.req(`/api/v1/photos/albums/${albumId}`, { method: 'PATCH', json: { name: 'Hacked' } })).status, 403);
      const { kidPhoto, adminPhoto } = await verifyUploadsAndPermissions(admin, kid, albumId);
      await verifySocialAndStorage(admin, kid, albumId, kidPhoto, adminPhoto);
    } finally {
      await srv.stop();
    }
  });
});
