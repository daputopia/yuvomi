/**
 * Module: Photo media validation & pure-JS server-side thumbnail generation
 * Purpose: Validate uploaded photo/video magic bytes, parse dimensions, and
 *          generate compact server-side thumbnails with zero external npm
 *          dependencies (uses only Node built-in node:zlib).
 *
 * Supported server-side thumbnail strategies:
 *   1. PNG: full pure-JS PNG decode -> box/area downscale -> PNG encode.
 *   2. JPEG: reads SOF dimensions and extracts embedded EXIF/APP1 JPEG thumbnail
 *      when present (standard on iOS/Android camera photos).
 *   3. Small images (<= 160 KB): can be reused directly as thumbnails if needed.
 *   4. Client-supplied thumbnails (PUT /api/v1/photos/:id/thumbnail) are also
 *      validated by magic bytes for videos & non-EXIF JPEGs/WebP/HEIC.
 */

import { inflateSync, deflateSync } from 'node:zlib';

type MediaKind = 'image' | 'video';

interface MediaSignature {
  mime: string;
  mediaType: MediaKind;
  ext: string;
}

interface GeneratedThumbnail {
  buffer: Buffer;
  mime: string;
  ext: string;
  width: number | null;
  height: number | null;
}

interface ImageDimensions {
  width: number;
  height: number;
}

export const ALLOWED_THUMB_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
]);

export function detectMediaSignature(buf: Buffer, declaredMime?: string): MediaSignature | null {
  if (!buf || buf.length < 12) return null;

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', mediaType: 'image', ext: 'jpg' };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return { mime: 'image/png', mediaType: 'image', ext: 'png' };
  }

  // GIF87a / GIF89a
  if (
    buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38
    && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61
  ) {
    return { mime: 'image/gif', mediaType: 'image', ext: 'gif' };
  }

  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return { mime: 'image/webp', mediaType: 'image', ext: 'webp' };
  }

  // WebM / Matroska EBML header: 1A 45 DF A3
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { mime: 'video/webm', mediaType: 'video', ext: 'webm' };
  }

  // ISO Base Media File Format: ....ftyp<brand>
  if (buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) {
    const brand = buf.subarray(8, 12).toString('ascii');
    if (brand === 'heic' || brand === 'heix' || brand === 'hevc' || brand === 'hevx') {
      return { mime: 'image/heic', mediaType: 'image', ext: 'heic' };
    }
    if (brand === 'mif1' || brand === 'msf1' || brand === 'heif') {
      const normalized = (declaredMime || '').toLowerCase().split(';')[0].trim();
      if (normalized === 'image/avif') return { mime: 'image/avif', mediaType: 'image', ext: 'avif' };
      return { mime: 'image/heif', mediaType: 'image', ext: 'heif' };
    }
    if (brand === 'avif' || brand === 'avis') {
      return { mime: 'image/avif', mediaType: 'image', ext: 'avif' };
    }
    if (brand === 'qt  ') {
      return { mime: 'video/quicktime', mediaType: 'video', ext: 'mov' };
    }
    // MP4 / M4V / 3GP / isom / mp41 / mp42 / avc1 / M4A-video
    const normalized = (declaredMime || '').toLowerCase().split(';')[0].trim();
    if (normalized === 'video/quicktime') {
      return { mime: 'video/quicktime', mediaType: 'video', ext: 'mov' };
    }
    return { mime: 'video/mp4', mediaType: 'video', ext: 'mp4' };
  }

  return null;
}

// --------------------------------------------------------
// Image dimension readers (PNG, JPEG, GIF, WebP)
// --------------------------------------------------------

export function readImageDimensions(buf: Buffer, mime: string): ImageDimensions | null {
  try {
    if (mime === 'image/png' && buf.length >= 24) {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      if (width > 0 && height > 0) return { width, height };
    }
    if (mime === 'image/gif' && buf.length >= 10) {
      const width = buf.readUInt16LE(6);
      const height = buf.readUInt16LE(8);
      if (width > 0 && height > 0) return { width, height };
    }
    if (mime === 'image/jpeg') {
      return readJpegDimensions(buf);
    }
    if (mime === 'image/webp' && buf.length >= 30) {
      const chunk = buf.subarray(12, 16).toString('ascii');
      if (chunk === 'VP8X') {
        const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        if (width > 0 && height > 0) return { width, height };
      } else if (chunk === 'VP8 ' && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
        const width = buf.readUInt16LE(26) & 0x3fff;
        const height = buf.readUInt16LE(28) & 0x3fff;
        if (width > 0 && height > 0) return { width, height };
      } else if (chunk === 'VP8L' && buf[20] === 0x2f) {
        const bits = buf.readUInt32LE(21);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >> 14) & 0x3fff) + 1;
        if (width > 0 && height > 0) return { width, height };
      }
    }
  } catch {
    return null;
  }
  return null;
}

function readJpegDimensions(buf: Buffer): ImageDimensions | null {
  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) break;
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) break;
    const marker = buf[offset];
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
    if (offset + 2 > buf.length) break;
    const len = buf.readUInt16BE(offset);
    if (len < 2 || offset + len > buf.length) break;
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    const isSof = (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf);
    if (isSof && len >= 7) {
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      if (width > 0 && height > 0) return { width, height };
    }
    offset += len;
  }
  return null;
}

/**
 * Extract an embedded EXIF JPEG thumbnail from a JPEG's APP1 segment when present.
 */
function extractJpegExifThumbnail(buf: Buffer): Buffer | null {
  if (buf.length < 24 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) break;
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) break;
    const marker = buf[offset];
    offset += 1;
    if (marker === 0xda || marker === 0xd9) break;
    if (offset + 2 > buf.length) break;
    const len = buf.readUInt16BE(offset);
    if (len < 2 || offset + len > buf.length) break;
    if (marker === 0xe1 && len > 16) {
      const seg = buf.subarray(offset + 2, offset + len);
      if (seg.subarray(0, 6).toString('ascii') === 'Exif\0\0') {
        // Scan Exif payload for embedded JPEG SOI (FF D8 FF) .. EOI (FF D9)
        const soi = seg.indexOf(Buffer.from([0xff, 0xd8, 0xff]), 6);
        if (soi !== -1) {
          const eoi = seg.lastIndexOf(Buffer.from([0xff, 0xd9]));
          if (eoi > soi + 16) {
            const thumb = Buffer.from(seg.subarray(soi, eoi + 2));
            if (thumb.length >= 64 && thumb.length < buf.length) {
              return thumb;
            }
          }
        }
      }
    }
    offset += len;
  }
  return null;
}

// --------------------------------------------------------
// Pure-JS PNG decoder + box-filter resizer + PNG encoder
// --------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

interface DecodedRgba {
  width: number;
  height: number;
  rgba: Uint8Array;
}

/** Decode standard 8-bit non-interlaced PNG to RGBA pixels. Returns null for unsupported variants. */
function decodePngToRgba(buf: Buffer): DecodedRgba | null {
  if (buf.length < 33) return null;
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idatParts: Buffer[] = [];

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) return null;
    const data = buf.subarray(dataStart, dataEnd);
    offset = dataEnd + 4;

    if (type === 'IHDR') {
      if (length < 13) return null;
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
      // Cap decoded image size to protect memory on 4 GB NAS (max ~40 MP)
      if (width <= 0 || height <= 0 || width * height > 40_000_000) return null;
      if (bitDepth !== 8 || interlace !== 0) return null;
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (!width || !height || idatParts.length === 0) return null;
  const bppMap: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = bppMap[colorType];
  if (!bpp) return null;

  const raw = inflateSync(Buffer.concat(idatParts));
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) return null;

  const unfilt = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const dstOff = y * stride;
    const prevOff = (y - 1) * stride;
    for (let x = 0; x < stride; x += 1) {
      const byte = raw[rowStart + 1 + x];
      const a = x >= bpp ? unfilt[dstOff + x - bpp] : 0;
      const b = y > 0 ? unfilt[prevOff + x] : 0;
      const c = (x >= bpp && y > 0) ? unfilt[prevOff + x - bpp] : 0;
      let val = byte;
      if (filter === 1) val = (byte + a) & 0xff;
      else if (filter === 2) val = (byte + b) & 0xff;
      else if (filter === 3) val = (byte + ((a + b) >>> 1)) & 0xff;
      else if (filter === 4) val = (byte + paethPredictor(a, b, c)) & 0xff;
      else if (filter !== 0) return null;
      unfilt[dstOff + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, px = 0; px < width * height; px += 1) {
    const out = px * 4;
    if (colorType === 6) {
      rgba[out] = unfilt[i++];
      rgba[out + 1] = unfilt[i++];
      rgba[out + 2] = unfilt[i++];
      rgba[out + 3] = unfilt[i++];
    } else if (colorType === 2) {
      rgba[out] = unfilt[i++];
      rgba[out + 1] = unfilt[i++];
      rgba[out + 2] = unfilt[i++];
      rgba[out + 3] = 255;
    } else if (colorType === 0) {
      const g = unfilt[i++];
      rgba[out] = g;
      rgba[out + 1] = g;
      rgba[out + 2] = g;
      rgba[out + 3] = 255;
    } else if (colorType === 4) {
      const g = unfilt[i++];
      const a = unfilt[i++];
      rgba[out] = g;
      rgba[out + 1] = g;
      rgba[out + 2] = g;
      rgba[out + 3] = a;
    } else if (colorType === 3 && palette) {
      const idx = unfilt[i++];
      rgba[out] = palette[idx * 3] ?? 0;
      rgba[out + 1] = palette[idx * 3 + 1] ?? 0;
      rgba[out + 2] = palette[idx * 3 + 2] ?? 0;
      rgba[out + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }

  return { width, height, rgba };
}

function resizeRgbaBox(src: DecodedRgba, maxEdge: number): DecodedRgba {
  const scale = Math.min(1, maxEdge / Math.max(src.width, src.height));
  const dstW = Math.max(1, Math.round(src.width * scale));
  const dstH = Math.max(1, Math.round(src.height * scale));
  const out = new Uint8Array(dstW * dstH * 4);

  const xRatio = src.width / dstW;
  const yRatio = src.height / dstH;

  for (let dy = 0; dy < dstH; dy += 1) {
    const sy0 = Math.floor(dy * yRatio);
    const sy1 = Math.max(sy0 + 1, Math.min(src.height, Math.ceil((dy + 1) * yRatio)));
    for (let dx = 0; dx < dstW; dx += 1) {
      const sx0 = Math.floor(dx * xRatio);
      const sx1 = Math.max(sx0 + 1, Math.min(src.width, Math.ceil((dx + 1) * xRatio)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1; sy += 1) {
        const rowBase = sy * src.width * 4;
        for (let sx = sx0; sx < sx1; sx += 1) {
          const p = rowBase + sx * 4;
          r += src.rgba[p];
          g += src.rgba[p + 1];
          b += src.rgba[p + 2];
          a += src.rgba[p + 3];
          count += 1;
        }
      }
      const d = (dy * dstW + dx) * 4;
      out[d] = Math.round(r / count);
      out[d + 1] = Math.round(g / count);
      out[d + 2] = Math.round(b / count);
      out[d + 3] = Math.round(a / count);
    }
  }

  return { width: dstW, height: dstH, rgba: out };
}

function encodeRgbaToPng(img: DecodedRgba): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(img.width, 0);
  ihdr.writeUInt32BE(img.height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = img.width * 4;
  const raw = Buffer.allocUnsafe(img.height * (stride + 1));
  for (let y = 0; y < img.height; y += 1) {
    const rowOut = y * (stride + 1);
    raw[rowOut] = 0; // None filter
    Buffer.from(img.rgba.buffer, img.rgba.byteOffset + y * stride, stride).copy(raw, rowOut + 1);
  }
  const compressed = deflateSync(raw, { level: 6 });

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Generate a server-side thumbnail for an uploaded photo buffer when possible.
 * Returns null when no server-side downscaled thumbnail could be produced
 * (e.g. video without client poster, or JPEG without EXIF thumbnail — caller
 * falls back to serving original for images or waiting for client thumbnail).
 */
export function generateServerThumbnail(buf: Buffer, mime: string, maxEdge = 400): GeneratedThumbnail | null {
  try {
    if (mime === 'image/png') {
      const decoded = decodePngToRgba(buf);
      if (!decoded) return null;
      if (Math.max(decoded.width, decoded.height) <= maxEdge && buf.length <= 160 * 1024) {
        return { buffer: buf, mime: 'image/png', ext: 'png', width: decoded.width, height: decoded.height };
      }
      const resized = resizeRgbaBox(decoded, maxEdge);
      const png = encodeRgbaToPng(resized);
      return { buffer: png, mime: 'image/png', ext: 'png', width: resized.width, height: resized.height };
    }

    if (mime === 'image/jpeg') {
      const exifThumb = extractJpegExifThumbnail(buf);
      if (exifThumb) {
        const dims = readJpegDimensions(exifThumb);
        return {
          buffer: exifThumb,
          mime: 'image/jpeg',
          ext: 'jpg',
          width: dims?.width ?? null,
          height: dims?.height ?? null,
        };
      }
    }
  } catch {
    return null;
  }
  return null;
}
