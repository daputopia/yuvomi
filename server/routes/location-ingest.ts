/**
 * Module: Location Ingest Route (OwnTracks HTTP mode & Home Assistant webhook)
 * Purpose: Token-authenticated background location ingest endpoint mounted BEFORE
 *          session requireAuth so mobile trackers (OwnTracks Android/iOS, Home Assistant)
 *          can POST updates without browser cookies or CSRF tokens.
 */
// @ts-expect-error express 5 ships no type declarations (TS7016)
import { validateRequest } from '../api/validate-request.ts';
import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import * as db from '../db.js';
import { householdDisabledModules } from '../services/household-modules.js';
import {
  LOCATION_ERROR_TEXT,
  LocationError,
  authenticateIngestToken,
  notifyPlaceTransitions,
  parseIngestPayload,
  recordLocationPoint,
} from '../services/location.ts';
import type { LocationDb } from '../services/location.ts';

const router = express.Router();

const ingestLimiter = rateLimit({
  windowMs: 60_000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => ipKeyGenerator(req.ip || ''),
  message: { error: 'Too many location updates.', code: 429 },
});

function extractToken(req: any): string {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
    if (auth.startsWith('Basic ')) {
      try {
        const decoded = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8');
        const idx = decoded.indexOf(':');
        if (idx >= 0) return decoded.slice(idx + 1).trim();
      } catch {
        return '';
      }
    }
  }
  if (typeof req.query.token === 'string') return req.query.token.trim();
  const headerToken = req.headers['x-location-token'];
  if (typeof headerToken === 'string') return headerToken.trim();
  return '';
}

router.post('/', validateRequest(), ingestLimiter, async (req: any, res: any, next: any) => {
  try {
    const database = db.get() as LocationDb;
    if (householdDisabledModules(database).has('location')) {
      return res.status(503).json({ error: 'Location sharing module is disabled.', code: 503, reason: 'module_disabled' });
    }

    const token = extractToken(req);
    const auth = authenticateIngestToken(database, token);
    if (!auth) {
      return res.status(401).json({ error: 'Invalid or missing location ingest token.', code: 401, reason: 'invalid_token' });
    }

    const parsed = parseIngestPayload(req.body);
    if (parsed.kind === 'ignored') {
      return parsed.isOwnTracks ? res.status(200).json([]) : res.status(200).json({ ok: true, ignored: true, type: parsed.type });
    }

    const recorded = recordLocationPoint(database, {
      userId: auth.userId,
      latitude: parsed.latitude,
      longitude: parsed.longitude,
      accuracy: parsed.accuracy,
      battery: parsed.battery,
      source: parsed.source,
      recordedAt: parsed.recordedAt,
    });

    if (recorded.transitions.length > 0) {
      await notifyPlaceTransitions(database, auth.userId, recorded.transitions);
    }

    if (parsed.isOwnTracks) {
      return res.status(200).json([]);
    }
    return res.status(200).json({
      ok: true,
      pointId: recorded.pointId,
      recordedAt: recorded.recordedAt,
      transitions: recorded.transitions.map((t) => ({ placeId: t.placeId, placeName: t.placeName, eventType: t.eventType })),
    });
  } catch (err) {
    if (err instanceof LocationError) {
      return res.status(err.status).json({ error: LOCATION_ERROR_TEXT[err.reason] || LOCATION_ERROR_TEXT.location_error, code: err.status, reason: err.reason });
    }
    return next(err);
  }
});

export default router;
