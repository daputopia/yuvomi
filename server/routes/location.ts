/**
 * Module: Family Location Sharing API
 * Purpose: Authenticated routes for viewing shared family locations, reporting
 *          in-app PWA geolocation, managing per-viewer privacy rules, Family Places,
 *          recent history, purge, and per-member background ingest tokens.
 */
// @ts-expect-error express 5 ships no type declarations (TS7016)
import { validateRequest } from '../api/validate-request.ts';
import express from 'express';
import * as db from '../db.js';
import { isAdminRequest, refuseAdmin, requireAdmin } from '../middleware/require-admin.js';
import {
  LOCATION_ERROR_TEXT,
  LocationError,
  assertCanManageSubject,
  createIngestToken,
  createPlace,
  deletePlace,
  getLocationConfig,
  getLocationHistory,
  getRecentPlaceEvents,
  getSharingRulesForSubject,
  listFamilyLocations,
  listIngestTokens,
  listPlaces,
  notifyPlaceTransitions,
  purgeLocationHistory,
  recordLocationPoint,
  revokeIngestToken,
  setSharingRule,
  updateLocationConfig,
  updatePlace,
} from '../services/location.ts';
import type { LocationDb } from '../services/location.ts';

const router = express.Router();

function handleError(err: unknown, res: any, next: any) {
  if (err instanceof LocationError) {
    return res.status(err.status).json({ error: LOCATION_ERROR_TEXT[err.reason] || LOCATION_ERROR_TEXT.location_error, code: err.status, reason: err.reason });
  }
  return next(err);
}

function getUserId(req: any): number {
  return Number((req as express.Request & { authUserId?: number }).authUserId);
}

function isChildUser(database: LocationDb, userId: number): boolean {
  const row = database.prepare('SELECT family_role FROM users WHERE id = ?').get(userId) as { family_role?: string } | undefined;
  return row?.family_role === 'child';
}

router.get('/members', validateRequest(), (req: any, res: any, next: any) => {
  try {
    const database = db.get() as LocationDb;
    const viewerId = getUserId(req);
    const members = listFamilyLocations(database, viewerId);
    const places = listPlaces(database);
    const config = getLocationConfig(database);
    return res.json({ members, places, config });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.post('/report', validateRequest(), async (req: any, res: any, next: any) => {
  try {
    const database = db.get() as LocationDb;
    const userId = getUserId(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const recorded = recordLocationPoint(database, {
      userId,
      latitude: Number(body.latitude),
      longitude: Number(body.longitude),
      accuracy: body.accuracy !== undefined ? Number(body.accuracy) : null,
      battery: body.battery !== undefined ? Number(body.battery) : null,
      source: 'pwa',
      recordedAt: typeof body.recordedAt === 'string' ? body.recordedAt : null,
    });
    if (recorded.transitions.length > 0) {
      await notifyPlaceTransitions(database, userId, recorded.transitions);
    }
    return res.status(201).json({
      ok: true,
      pointId: recorded.pointId,
      recordedAt: recorded.recordedAt,
      transitions: recorded.transitions.map((t) => ({ placeId: t.placeId, placeName: t.placeName, eventType: t.eventType })),
    });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.get('/sharing', validateRequest(), (req: any, res: any, next: any) => {
  try {
    const database = db.get() as LocationDb;
    const actorId = getUserId(req);
    const actorIsAdmin = isAdminRequest(req);
    const subjectId = req.query.subject_id ? Number.parseInt(String(req.query.subject_id), 10) : actorId;
    if (!Number.isFinite(subjectId)) {
      return res.status(400).json({ error: 'Invalid subject_id.', code: 400 });
    }
    if (subjectId !== actorId) {
      assertCanManageSubject(database, actorId, actorIsAdmin, subjectId);
    }
    const rules = getSharingRulesForSubject(database, subjectId);
    const subjectRow = database.prepare('SELECT id, family_role FROM users WHERE id = ?').get(subjectId) as { id: number; family_role?: string } | undefined;
    const canEdit = subjectRow?.family_role === 'child' ? actorIsAdmin : subjectId === actorId;
    return res.json({ subjectUserId: subjectId, canEdit, rules });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.put('/sharing', validateRequest(), (req: any, res: any, next: any) => {
  try {
    const database = db.get() as LocationDb;
    const actorId = getUserId(req);
    const actorIsAdmin = isAdminRequest(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const subjectUserId = body.subject_user_id !== undefined
      ? Number.parseInt(String(body.subject_user_id), 10)
      : actorId;
    const viewerUserId = Number.parseInt(String(body.viewer_user_id), 10);
    if (!Number.isFinite(subjectUserId) || !Number.isFinite(viewerUserId)) {
      return res.status(400).json({ error: 'Valid subject_user_id and viewer_user_id are required.', code: 400 });
    }
    const updated = setSharingRule(database, {
      actorUserId: actorId,
      actorIsAdmin,
      subjectUserId,
      viewerUserId,
      mode: body.mode,
      durationMinutes: body.duration_minutes,
    });
    return res.json(updated);
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.get('/places', validateRequest(), (_req: any, res: any, next: any) => {
  try {
    const database = db.get() as LocationDb;
    return res.json({ places: listPlaces(database) });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.post('/places', validateRequest(), (req: any, res: any, next: any) => {
  try {
    const database = db.get() as LocationDb;
    const userId = getUserId(req);
    if (isChildUser(database, userId) && !isAdminRequest(req)) {
      return res.status(403).json({ error: 'Only adults or admins can manage Family Places.', code: 403, reason: 'child_restricted' });
    }
    const place = createPlace(database, userId, (req.body || {}) as Record<string, unknown>);
    return res.status(201).json({ place });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.put('/places/:id', validateRequest(), (req: any, res: any, next: any) => {
  try {
    const database = db.get() as LocationDb;
    const userId = getUserId(req);
    if (isChildUser(database, userId) && !isAdminRequest(req)) {
      return res.status(403).json({ error: 'Only adults or admins can manage Family Places.', code: 403, reason: 'child_restricted' });
    }
    const placeId = Number.parseInt(req.params.id, 10);
    if (!Number.isFinite(placeId)) return res.status(400).json({ error: 'Invalid place id.', code: 400 });
    const place = updatePlace(database, placeId, (req.body || {}) as Record<string, unknown>);
    return res.json({ place });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.delete('/places/:id', validateRequest(), (req: any, res: any, next: any) => {
  try {
    const database = db.get() as LocationDb;
    const userId = getUserId(req);
    if (isChildUser(database, userId) && !isAdminRequest(req)) {
      return res.status(403).json({ error: 'Only adults or admins can manage Family Places.', code: 403, reason: 'child_restricted' });
    }
    const placeId = Number.parseInt(req.params.id, 10);
    if (!Number.isFinite(placeId)) return res.status(400).json({ error: 'Invalid place id.', code: 400 });
    deletePlace(database, placeId);
    return res.status(204).end();
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.get('/history', validateRequest(), (req: any, res: any, next: any) => {
  try {
    const database = db.get() as LocationDb;
    const viewerUserId = getUserId(req);
    const viewerIsAdmin = isAdminRequest(req);
    const targetUserId = req.query.user_id ? Number.parseInt(String(req.query.user_id), 10) : viewerUserId;
    if (!Number.isFinite(targetUserId)) return res.status(400).json({ error: 'Invalid user_id.', code: 400 });
    const hours = req.query.hours ? Number.parseInt(String(req.query.hours), 10) : 24;
    const points = getLocationHistory(database, { viewerUserId, viewerIsAdmin, targetUserId, hours });
    return res.json({ userId: targetUserId, points });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.get('/events', validateRequest(), (req: any, res: any, next: any) => {
  try {
    const database = db.get() as LocationDb;
    const viewerUserId = getUserId(req);
    const limit = req.query.limit ? Number.parseInt(String(req.query.limit), 10) : 50;
    const events = getRecentPlaceEvents(database, viewerUserId, Number.isFinite(limit) ? limit : 50);
    return res.json({ events });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.post('/purge', validateRequest(), (req: any, res: any, next: any) => {
  try {
    const database = db.get() as LocationDb;
    const actorUserId = getUserId(req);
    const actorIsAdmin = isAdminRequest(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const rawScope = typeof body.scope === 'string' ? body.scope : 'self';
    if (rawScope !== 'self' && rawScope !== 'all' && rawScope !== 'expired') {
      return res.status(400).json({ error: 'scope must be self, all, or expired.', code: 400 });
    }
    const targetUserId = body.user_id !== undefined ? Number.parseInt(String(body.user_id), 10) : undefined;
    const result = purgeLocationHistory(database, { actorUserId, actorIsAdmin, scope: rawScope, targetUserId });
    return res.json({ ok: true, ...result });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.get('/tokens', validateRequest(), (req: any, res: any, next: any) => {
  try {
    const database = db.get() as LocationDb;
    const actorId = getUserId(req);
    const actorIsAdmin = isAdminRequest(req);
    const subjectId = req.query.subject_id ? Number.parseInt(String(req.query.subject_id), 10) : actorId;
    if (!Number.isFinite(subjectId)) return res.status(400).json({ error: 'Invalid subject_id.', code: 400 });
    assertCanManageSubject(database, actorId, actorIsAdmin, subjectId);
    return res.json({ subjectUserId: subjectId, tokens: listIngestTokens(database, subjectId) });
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.post('/tokens', validateRequest(), (req: any, res: any, next: any) => {
  try {
    const database = db.get() as LocationDb;
    const actorId = getUserId(req);
    const actorIsAdmin = isAdminRequest(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const subjectUserId = body.subject_user_id !== undefined
      ? Number.parseInt(String(body.subject_user_id), 10)
      : actorId;
    if (!Number.isFinite(subjectUserId)) return res.status(400).json({ error: 'Invalid subject_user_id.', code: 400 });
    const created = createIngestToken(database, {
      actorUserId: actorId,
      actorIsAdmin,
      subjectUserId,
      label: typeof body.label === 'string' ? body.label : undefined,
    });
    return res.status(201).json(created);
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.delete('/tokens/:id', validateRequest(), (req: any, res: any, next: any) => {
  try {
    const database = db.get() as LocationDb;
    const actorId = getUserId(req);
    const actorIsAdmin = isAdminRequest(req);
    const tokenId = Number.parseInt(req.params.id, 10);
    if (!Number.isFinite(tokenId)) return res.status(400).json({ error: 'Invalid token id.', code: 400 });
    revokeIngestToken(database, { actorUserId: actorId, actorIsAdmin, tokenId });
    return res.status(204).end();
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.get('/config', validateRequest(), (_req: any, res: any, next: any) => {
  try {
    const database = db.get() as LocationDb;
    return res.json(getLocationConfig(database));
  } catch (err) {
    return handleError(err, res, next);
  }
});

router.put('/config', validateRequest(), requireAdmin, (req: any, res: any, next: any) => {
  try {
    const database = db.get() as LocationDb;
    const body = (req.body || {}) as Record<string, unknown>;
    const updated = updateLocationConfig(database, {
      retentionDays: body.retention_days !== undefined ? body.retention_days : body.retentionDays,
      tileUrl: body.tile_url !== undefined ? body.tile_url : body.tileUrl,
    });
    return res.json(updated);
  } catch (err) {
    return handleError(err, res, next);
  }
});

export default router;
