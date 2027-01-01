/**
 * Module: Family Location Sharing Service
 * Purpose: Privacy-first family location tracking, per-viewer sharing rules,
 *          Family Places geofencing with arrive/leave notifications, OwnTracks HTTP
 *          and Home Assistant webhook payload parsing, and retention/purge management.
 */
import crypto from 'node:crypto';
import { createLogger } from '../logger.js';
import { withTx } from '../db/tx.ts';
import type { SqliteDatabase } from '../db/handle.ts';
import type { TxDatabase } from '../db/tx.ts';
import { householdDisabledModules } from './household-modules.js';
import { householdMemberSql, isHouseholdMember } from './household-members.js';
import { sendPersonalNotice } from './notifications.js';

const log = createLogger('Location');

export type LocationDb = SqliteDatabase & TxDatabase;
type SharingMode = 'never' | 'always' | 'temporary' | 'places_only';
type LocationSource = 'pwa' | 'owntracks' | 'homeassistant' | 'manual';

const DEFAULT_TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const DEFAULT_RETENTION_DAYS = 7;
const MIN_RETENTION_DAYS = 1;
const MAX_RETENTION_DAYS = 90;
const DEFAULT_CENTER: readonly [number, number] = [43.82, -79.12];
const VALID_SHARING_MODES: readonly SharingMode[] = ['never', 'always', 'temporary', 'places_only'];
const VALID_PLACE_ICONS = ['map-pin', 'home', 'graduation-cap', 'briefcase', 'music', 'heart', 'shopping-bag', 'dumbbell', 'trees', 'star'] as const;

const EARTH_RADIUS_M = 6_371_000;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

interface LocationPointInput {
  userId: number;
  latitude: number;
  longitude: number;
  accuracy?: number | null;
  battery?: number | null;
  source: LocationSource;
  recordedAt?: string | null;
}

interface PlaceRow {
  id: number;
  name: string;
  icon: string;
  color: string;
  latitude: number;
  longitude: number;
  radius_m: number;
  notify_on_arrive: number;
  notify_on_leave: number;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

interface GeofenceTransition {
  placeId: number;
  placeName: string;
  eventType: 'arrive' | 'leave';
  notifyOnArrive: boolean;
  notifyOnLeave: boolean;
  occurredAt: string;
}

interface ParsedIngestLocation {
  kind: 'location';
  latitude: number;
  longitude: number;
  accuracy: number | null;
  battery: number | null;
  source: LocationSource;
  recordedAt: string;
  isOwnTracks: boolean;
}

interface ParsedIngestIgnored {
  kind: 'ignored';
  type: string;
  isOwnTracks: boolean;
}

type ParsedIngestResult = ParsedIngestLocation | ParsedIngestIgnored;

export class LocationError extends Error {
  status: number;
  reason: string;
  constructor(status: number, message: string, reason = 'location_error') {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

/** Great-circle distance in meters using the Haversine formula. */
export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

/**
 * Hysteresis-aware geofence edge detection:
 * - Enters when distance <= radiusMeters.
 * - Leaves when distance > radiusMeters + buffer (25..50m based on GPS accuracy)
 *   so boundary jitter does not spam arrive/leave alerts.
 */
export function evaluateGeofenceTransition(params: {
  wasInside: boolean;
  distanceMeters: number;
  radiusMeters: number;
  accuracyMeters?: number | null;
}): 'arrive' | 'leave' | null {
  const { wasInside, distanceMeters, radiusMeters, accuracyMeters } = params;
  const acc = typeof accuracyMeters === 'number' && Number.isFinite(accuracyMeters) && accuracyMeters > 0
    ? accuracyMeters
    : 0;
  const leaveBuffer = Math.max(25, Math.min(acc, 50));
  if (!wasInside && distanceMeters <= radiusMeters) return 'arrive';
  if (wasInside && distanceMeters > radiusMeters + leaveBuffer) return 'leave';
  return null;
}

function validateCoordinates(lat: unknown, lon: unknown): { latitude: number; longitude: number } {
  const latitude = typeof lat === 'number' ? lat : Number(lat);
  const longitude = typeof lon === 'number' ? lon : Number(lon);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    throw new LocationError(400, 'latitude must be a number between -90 and 90.', 'invalid_coordinates');
  }
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new LocationError(400, 'longitude must be a number between -180 and 180.', 'invalid_coordinates');
  }
  return { latitude, longitude };
}

function normalizeOptionalNumber(val: unknown, min: number, max: number): number | null {
  if (val === undefined || val === null || val === '') return null;
  const num = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(num)) return null;
  return Math.max(min, Math.min(max, num));
}

function normalizeTimestamp(raw: unknown, fallbackNow = new Date()): string {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (typeof raw === 'string' && raw.trim()) {
    const d = new Date(raw.trim());
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return fallbackNow.toISOString();
}

/**
 * Parse an incoming OwnTracks HTTP mode or Home Assistant device_tracker/webhook payload.
 */
export function parseIngestPayload(body: unknown, now = new Date()): ParsedIngestResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new LocationError(400, 'Payload must be a JSON object.', 'invalid_payload');
  }
  const obj = body as Record<string, unknown>;

  if (typeof obj._type === 'string') {
    const otType = obj._type;
    if (otType === 'location' || otType === 'transition') {
      const { latitude, longitude } = validateCoordinates(obj.lat, obj.lon);
      const accuracy = normalizeOptionalNumber(obj.acc, 0, 100_000);
      const batteryRaw = normalizeOptionalNumber(obj.batt, 0, 100);
      const battery = batteryRaw !== null ? Math.round(batteryRaw) : null;
      const recordedAt = normalizeTimestamp(obj.tst, now);
      return {
        kind: 'location',
        latitude,
        longitude,
        accuracy,
        battery,
        source: 'owntracks',
        recordedAt,
        isOwnTracks: true,
      };
    }
    return { kind: 'ignored', type: otType, isOwnTracks: true };
  }

  const rawLat = obj.latitude !== undefined ? obj.latitude : obj.lat;
  const rawLon = obj.longitude !== undefined ? obj.longitude : obj.lon;
  if (rawLat === undefined || rawLon === undefined) {
    throw new LocationError(400, 'Missing latitude/longitude coordinates.', 'invalid_payload');
  }
  const { latitude, longitude } = validateCoordinates(rawLat, rawLon);
  const accuracy = normalizeOptionalNumber(
    obj.gps_accuracy !== undefined ? obj.gps_accuracy : obj.accuracy,
    0,
    100_000,
  );
  const batteryRaw = normalizeOptionalNumber(
    obj.battery_level !== undefined ? obj.battery_level : obj.battery,
    0,
    100,
  );
  const battery = batteryRaw !== null ? Math.round(batteryRaw) : null;
  const recordedAt = normalizeTimestamp(
    obj.timestamp !== undefined ? obj.timestamp : obj.recorded_at,
    now,
  );
  const source: LocationSource = obj.source === 'pwa' || obj.source === 'owntracks' || obj.source === 'manual'
    ? obj.source
    : 'homeassistant';

  return {
    kind: 'location',
    latitude,
    longitude,
    accuracy,
    battery,
    source,
    recordedAt,
    isOwnTracks: false,
  };
}

/** Resolve effective sharing mode, expiring temporary shares cleanly. */
export function effectiveSharingMode(
  rule: { mode: string; expires_at?: string | null } | null | undefined,
  nowIso = new Date().toISOString(),
): SharingMode {
  if (!rule) return 'never';
  if (rule.mode === 'temporary') {
    if (!rule.expires_at || rule.expires_at <= nowIso) return 'never';
    return 'temporary';
  }
  if (rule.mode === 'always' || rule.mode === 'places_only') return rule.mode;
  return 'never';
}

function hashIngestToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

function generateIngestToken(): { raw: string; hash: string; prefix: string } {
  const raw = 'ylv_' + crypto.randomBytes(24).toString('base64url');
  return { raw, hash: hashIngestToken(raw), prefix: raw.slice(0, 10) };
}

function getConfigValue(db: LocationDb, key: string): string | null {
  const row = db.prepare('SELECT value FROM sync_config WHERE key = ?').get(key) as { value?: string } | undefined;
  return typeof row?.value === 'string' ? row.value : null;
}

function setConfigValue(db: LocationDb, key: string, value: string): void {
  db.prepare(
    "INSERT INTO sync_config (key, value, updated_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(key, value);
}

function resolveRetentionDays(db: LocationDb): number {
  const raw = getConfigValue(db, 'location_retention_days');
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  if (!Number.isFinite(parsed)) return DEFAULT_RETENTION_DAYS;
  return Math.max(MIN_RETENTION_DAYS, Math.min(MAX_RETENTION_DAYS, parsed));
}

function resolveTileUrl(db: LocationDb): string {
  const fromDb = getConfigValue(db, 'location_tile_url');
  if (fromDb && /^https?:\/\//i.test(fromDb)) return fromDb;
  const fromEnv = (process.env.LOCATION_TILE_URL || '').trim();
  if (fromEnv && /^https?:\/\//i.test(fromEnv)) return fromEnv;
  return DEFAULT_TILE_URL;
}

export function getLocationConfig(db: LocationDb): {
  retentionDays: number;
  tileUrl: string;
  defaultCenter: readonly [number, number];
} {
  return {
    retentionDays: resolveRetentionDays(db),
    tileUrl: resolveTileUrl(db),
    defaultCenter: DEFAULT_CENTER,
  };
}

export function updateLocationConfig(
  db: LocationDb,
  input: { retentionDays?: unknown; tileUrl?: unknown },
): { retentionDays: number; tileUrl: string; defaultCenter: readonly [number, number] } {
  withTx(db, () => {
    if (input.retentionDays !== undefined) {
      const days = Number.parseInt(String(input.retentionDays), 10);
      if (!Number.isFinite(days) || days < MIN_RETENTION_DAYS || days > MAX_RETENTION_DAYS) {
        throw new LocationError(400, 'retention_days must be between ' + MIN_RETENTION_DAYS + ' and ' + MAX_RETENTION_DAYS + '.', 'invalid_config');
      }
      setConfigValue(db, 'location_retention_days', String(days));
    }
    if (input.tileUrl !== undefined) {
      const url = String(input.tileUrl ?? '').trim();
      if (url === '') {
        db.prepare("DELETE FROM sync_config WHERE key = 'location_tile_url'").run();
      } else {
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          throw new LocationError(400, 'tile_url must be a valid http(s) URL template.', 'invalid_config');
        }
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          throw new LocationError(400, 'tile_url must use http or https.', 'invalid_config');
        }
        if (!url.includes('{z}') || !url.includes('{x}') || !url.includes('{y}')) {
          throw new LocationError(400, 'tile_url must include {z}, {x}, and {y} placeholders.', 'invalid_config');
        }
        setConfigValue(db, 'location_tile_url', url);
      }
    }
  });
  return getLocationConfig(db);
}

function pruneExpiredLocationData(db: LocationDb, now = new Date()): { pointsDeleted: number; eventsDeleted: number } {
  const days = resolveRetentionDays(db);
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
  return withTx(db, () => {
    const p = db.prepare('DELETE FROM location_points WHERE recorded_at < ?').run(cutoff) as { changes?: number };
    const e = db.prepare('DELETE FROM location_place_events WHERE occurred_at < ?').run(cutoff) as { changes?: number };
    return { pointsDeleted: Number(p.changes || 0), eventsDeleted: Number(e.changes || 0) };
  });
}

export function recordLocationPoint(
  db: LocationDb,
  input: LocationPointInput,
  now = new Date(),
): { pointId: number; recordedAt: string; transitions: GeofenceTransition[] } {
  const { latitude, longitude } = validateCoordinates(input.latitude, input.longitude);
  const accuracy = normalizeOptionalNumber(input.accuracy, 0, 100_000);
  const batteryRaw = normalizeOptionalNumber(input.battery, 0, 100);
  const battery = batteryRaw !== null ? Math.round(batteryRaw) : null;
  const recordedAt = normalizeTimestamp(input.recordedAt, now);

  const result = withTx(db, () => {
    const ins = db.prepare(
      'INSERT INTO location_points (user_id, latitude, longitude, accuracy, battery, source, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(input.userId, latitude, longitude, accuracy, battery, input.source, recordedAt);

    const places = db.prepare('SELECT * FROM location_places').all() as PlaceRow[];
    const existingStates = db.prepare(
      'SELECT place_id, inside FROM location_place_state WHERE user_id = ?',
    ).all(input.userId) as { place_id: number; inside: number }[];
    const stateMap = new Map<number, boolean>(existingStates.map((s) => [s.place_id, s.inside === 1]));

    const upsertState = db.prepare(
      'INSERT INTO location_place_state (user_id, place_id, inside, changed_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, place_id) DO UPDATE SET inside = excluded.inside, changed_at = excluded.changed_at',
    );
    const insertEvent = db.prepare(
      'INSERT INTO location_place_events (user_id, place_id, event_type, occurred_at) VALUES (?, ?, ?, ?)',
    );

    const transitions: GeofenceTransition[] = [];
    for (const place of places) {
      const dist = haversineMeters(latitude, longitude, place.latitude, place.longitude);
      const hasState = stateMap.has(place.id);
      const wasInside = stateMap.get(place.id) ?? false;

      if (!hasState) {
        const isInside = dist <= place.radius_m;
        upsertState.run(input.userId, place.id, isInside ? 1 : 0, recordedAt);
        continue;
      }

      const edge = evaluateGeofenceTransition({
        wasInside,
        distanceMeters: dist,
        radiusMeters: place.radius_m,
        accuracyMeters: accuracy,
      });
      if (edge) {
        upsertState.run(input.userId, place.id, edge === 'arrive' ? 1 : 0, recordedAt);
        insertEvent.run(input.userId, place.id, edge, recordedAt);
        transitions.push({
          placeId: place.id,
          placeName: place.name,
          eventType: edge,
          notifyOnArrive: place.notify_on_arrive === 1,
          notifyOnLeave: place.notify_on_leave === 1,
          occurredAt: recordedAt,
        });
      }
    }

    return { pointId: Number((ins as unknown as { lastInsertRowid: number | bigint }).lastInsertRowid), recordedAt, transitions };
  });

  try {
    pruneExpiredLocationData(db, now);
  } catch (err) {
    log.warn('Failed to prune expired location history:', (err as Error)?.message || err);
  }

  return result;
}

export async function notifyPlaceTransitions(
  db: LocationDb,
  subjectUserId: number,
  transitions: GeofenceTransition[],
  opts: { nowIso?: string; sendNotice?: typeof sendPersonalNotice } = {},
): Promise<number> {
  if (!transitions.length) return 0;
  if (householdDisabledModules(db).has('location')) return 0;

  const subject = db.prepare(
    `SELECT id, display_name, username FROM users u WHERE u.id = ? AND ${householdMemberSql('u')}`,
  ).get(subjectUserId) as { id: number; display_name?: string | null; username: string } | undefined;
  if (!subject) return 0;

  const subjectName = (subject.display_name || subject.username || 'Family member').trim();
  const nowIso = opts.nowIso || new Date().toISOString();
  const sendNotice = opts.sendNotice || sendPersonalNotice;

  const rules = db.prepare(
    'SELECT viewer_user_id, mode, expires_at FROM location_sharing_rules WHERE subject_user_id = ?',
  ).all(subjectUserId) as { viewer_user_id: number; mode: string; expires_at: string | null }[];

  const eligibleViewers = rules
    .filter((r) => r.viewer_user_id !== subjectUserId && effectiveSharingMode(r, nowIso) !== 'never')
    .map((r) => r.viewer_user_id);

  if (!eligibleViewers.length) return 0;

  let dispatched = 0;
  const tasks: Promise<unknown>[] = [];
  for (const tr of transitions) {
    if (tr.eventType === 'arrive' && !tr.notifyOnArrive) continue;
    if (tr.eventType === 'leave' && !tr.notifyOnLeave) continue;

    const verb = tr.eventType === 'arrive' ? 'arrived at' : 'left';
    const payload = {
      title: 'Location',
      body: subjectName + ' ' + verb + ' ' + tr.placeName,
      tag: 'location-' + subjectUserId + '-' + tr.placeId + '-' + tr.eventType,
      url: '/location',
    };

    for (const viewerId of eligibleViewers) {
      dispatched += 1;
      tasks.push(sendNotice(db, viewerId, { module: 'location', payload }));
    }
  }

  await Promise.allSettled(tasks);
  return dispatched;
}

interface MemberRow {
  id: number;
  username: string;
  display_name: string | null;
  role: string;
  family_role: string | null;
  avatar_color: string | null;
  avatar_key: string | null;
}

export function listFamilyLocations(db: LocationDb, viewerUserId: number, nowIso = new Date().toISOString()) {
  const members = db.prepare(
    `SELECT u.id, u.username, u.display_name, u.role, u.family_role, u.avatar_color, u.avatar_key FROM users u WHERE ${householdMemberSql('u')} ORDER BY u.id ASC`,
  ).all() as MemberRow[];

  const rules = db.prepare(
    'SELECT subject_user_id, mode, expires_at FROM location_sharing_rules WHERE viewer_user_id = ?',
  ).all(viewerUserId) as { subject_user_id: number; mode: string; expires_at: string | null }[];
  const ruleBySubject = new Map(rules.map((r) => [r.subject_user_id, r]));

  const latestStmt = db.prepare(
    'SELECT id, latitude, longitude, accuracy, battery, source, recorded_at FROM location_points WHERE user_id = ? ORDER BY recorded_at DESC, id DESC LIMIT 1',
  );
  const insidePlacesStmt = db.prepare(
    'SELECT p.id, p.name, p.icon, p.color, s.changed_at FROM location_place_state s JOIN location_places p ON p.id = s.place_id WHERE s.user_id = ? AND s.inside = 1 ORDER BY s.changed_at DESC LIMIT 1',
  );

  return members.map((m) => {
    const isSelf = m.id === viewerUserId;
    const rawRule = ruleBySubject.get(m.id);
    const mode: SharingMode = isSelf ? 'always' : effectiveSharingMode(rawRule, nowIso);
    const expiresAt = !isSelf && mode === 'temporary' ? (rawRule?.expires_at ?? null) : null;

    const latest = mode !== 'never'
      ? (latestStmt.get(m.id) as {
          id: number; latitude: number; longitude: number; accuracy: number | null;
          battery: number | null; source: string; recorded_at: string;
        } | undefined)
      : undefined;

    const currentPlace = mode !== 'never'
      ? (insidePlacesStmt.get(m.id) as {
          id: number; name: string; icon: string; color: string; changed_at: string;
        } | undefined) ?? null
      : null;

    const location = (mode === 'always' || mode === 'temporary') && latest
      ? {
          latitude: latest.latitude,
          longitude: latest.longitude,
          accuracy: latest.accuracy,
          battery: latest.battery,
          source: latest.source,
          recordedAt: latest.recorded_at,
        }
      : null;

    return {
      userId: m.id,
      username: m.username,
      displayName: m.display_name || m.username,
      role: m.role,
      familyRole: m.family_role,
      avatarColor: m.avatar_color,
      avatarKey: m.avatar_key,
      isSelf,
      sharingMode: mode,
      expiresAt,
      location,
      currentPlace,
      lastSeenAt: latest?.recorded_at ?? null,
      battery: (mode === 'always' || mode === 'temporary') ? (latest?.battery ?? null) : null,
    };
  });
}

function getHouseholdMember(db: LocationDb, userId: number): MemberRow | undefined {
  return db.prepare(
    `SELECT u.id, u.username, u.display_name, u.role, u.family_role, u.avatar_color, u.avatar_key FROM users u WHERE u.id = ? AND ${householdMemberSql('u')}`,
  ).get(userId) as MemberRow | undefined;
}

export function assertCanManageSubject(
  db: LocationDb,
  actorUserId: number,
  actorIsAdmin: boolean,
  subjectUserId: number,
): MemberRow {
  const subject = getHouseholdMember(db, subjectUserId);
  if (!subject) {
    throw new LocationError(404, 'Household member not found.', 'member_not_found');
  }
  const subjectIsChild = subject.family_role === 'child';
  if (subjectIsChild) {
    if (!actorIsAdmin) {
      throw new LocationError(403, 'Only admins can manage location sharing for children.', 'child_admin_only');
    }
    return subject;
  }
  if (subjectUserId !== actorUserId) {
    throw new LocationError(403, 'You can only manage your own location sharing settings.', 'self_only');
  }
  return subject;
}

export function getSharingRulesForSubject(db: LocationDb, subjectUserId: number, nowIso = new Date().toISOString()) {
  const members = db.prepare(
    `SELECT u.id, u.username, u.display_name, u.role, u.family_role, u.avatar_color FROM users u WHERE ${householdMemberSql('u')} AND u.id != ? ORDER BY u.id ASC`,
  ).all(subjectUserId) as MemberRow[];

  const rows = db.prepare(
    'SELECT viewer_user_id, mode, expires_at, updated_at FROM location_sharing_rules WHERE subject_user_id = ?',
  ).all(subjectUserId) as { viewer_user_id: number; mode: string; expires_at: string | null; updated_at: string }[];
  const byViewer = new Map(rows.map((r) => [r.viewer_user_id, r]));

  return members.map((m) => {
    const raw = byViewer.get(m.id);
    const mode = effectiveSharingMode(raw, nowIso);
    return {
      viewerUserId: m.id,
      displayName: m.display_name || m.username,
      familyRole: m.family_role,
      avatarColor: m.avatar_color,
      mode,
      expiresAt: mode === 'temporary' ? (raw?.expires_at ?? null) : null,
      updatedAt: raw?.updated_at ?? null,
    };
  });
}

export function setSharingRule(
  db: LocationDb,
  params: {
    actorUserId: number;
    actorIsAdmin: boolean;
    subjectUserId: number;
    viewerUserId: number;
    mode: unknown;
    durationMinutes?: unknown;
  },
  now = new Date(),
) {
  assertCanManageSubject(db, params.actorUserId, params.actorIsAdmin, params.subjectUserId);
  if (params.subjectUserId === params.viewerUserId) {
    throw new LocationError(400, 'Cannot set a sharing rule for yourself.', 'invalid_viewer');
  }
  if (!isHouseholdMember(db, params.viewerUserId)) {
    throw new LocationError(404, 'Viewer is not a household member.', 'viewer_not_found');
  }
  if (typeof params.mode !== 'string' || !VALID_SHARING_MODES.includes(params.mode as SharingMode)) {
    throw new LocationError(400, 'mode must be one of: ' + VALID_SHARING_MODES.join(', ') + '.', 'invalid_mode');
  }
  const mode = params.mode as SharingMode;

  let expiresAt: string | null = null;
  if (mode === 'temporary') {
    const minsRaw = params.durationMinutes !== undefined ? Number(params.durationMinutes) : 60;
    const mins = Number.isFinite(minsRaw) ? Math.max(5, Math.min(1440, Math.round(minsRaw))) : 60;
    expiresAt = new Date(now.getTime() + mins * 60_000).toISOString();
  }

  withTx(db, () => {
    db.prepare(
      "INSERT INTO location_sharing_rules (subject_user_id, viewer_user_id, mode, expires_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now')) ON CONFLICT(subject_user_id, viewer_user_id) DO UPDATE SET mode = excluded.mode, expires_at = excluded.expires_at, updated_by = excluded.updated_by, updated_at = excluded.updated_at",
    ).run(params.subjectUserId, params.viewerUserId, mode, expiresAt, params.actorUserId);
  });

  return { subjectUserId: params.subjectUserId, viewerUserId: params.viewerUserId, mode, expiresAt };
}

export function listPlaces(db: LocationDb): PlaceRow[] {
  return db.prepare('SELECT * FROM location_places ORDER BY name COLLATE NOCASE ASC, id ASC').all() as PlaceRow[];
}

function validatePlaceInput(body: Record<string, unknown>, isPartial: boolean) {
  const out: {
    name?: string;
    icon?: string;
    color?: string;
    latitude?: number;
    longitude?: number;
    radius_m?: number;
    notify_on_arrive?: number;
    notify_on_leave?: number;
  } = {};

  if (!isPartial || body.name !== undefined) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 80) {
      throw new LocationError(400, 'Place name must be 1 to 80 characters.', 'invalid_place');
    }
    out.name = name;
  }

  if (!isPartial || body.latitude !== undefined || body.longitude !== undefined) {
    const coords = validateCoordinates(body.latitude, body.longitude);
    out.latitude = coords.latitude;
    out.longitude = coords.longitude;
  }

  if (body.icon !== undefined) {
    const icon = String(body.icon).trim();
    out.icon = (VALID_PLACE_ICONS as readonly string[]).includes(icon) ? icon : 'map-pin';
  } else if (!isPartial) {
    out.icon = 'map-pin';
  }

  if (body.color !== undefined) {
    const color = String(body.color).trim();
    if (!COLOR_RE.test(color)) throw new LocationError(400, 'color must be a 6-digit hex color.', 'invalid_place');
    out.color = color;
  } else if (!isPartial) {
    out.color = '#2563eb';
  }

  if (body.radius_m !== undefined || body.radiusM !== undefined) {
    const rawR = body.radius_m !== undefined ? body.radius_m : body.radiusM;
    const r = Number.parseInt(String(rawR), 10);
    if (!Number.isFinite(r) || r < 25 || r > 5000) {
      throw new LocationError(400, 'radius_m must be between 25 and 5000 meters.', 'invalid_place');
    }
    out.radius_m = r;
  } else if (!isPartial) {
    out.radius_m = 150;
  }

  if (body.notify_on_arrive !== undefined || body.notifyOnArrive !== undefined) {
    const v = body.notify_on_arrive !== undefined ? body.notify_on_arrive : body.notifyOnArrive;
    out.notify_on_arrive = v ? 1 : 0;
  } else if (!isPartial) {
    out.notify_on_arrive = 1;
  }

  if (body.notify_on_leave !== undefined || body.notifyOnLeave !== undefined) {
    const v = body.notify_on_leave !== undefined ? body.notify_on_leave : body.notifyOnLeave;
    out.notify_on_leave = v ? 1 : 0;
  } else if (!isPartial) {
    out.notify_on_leave = 1;
  }

  return out;
}

export function createPlace(db: LocationDb, createdBy: number, body: Record<string, unknown>): PlaceRow {
  const data = validatePlaceInput(body, false);
  const id = withTx(db, () => {
    const res = db.prepare(
      'INSERT INTO location_places (name, icon, color, latitude, longitude, radius_m, notify_on_arrive, notify_on_leave, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(data.name, data.icon, data.color, data.latitude, data.longitude, data.radius_m, data.notify_on_arrive, data.notify_on_leave, createdBy);
    return Number((res as unknown as { lastInsertRowid: number | bigint }).lastInsertRowid);
  });
  return db.prepare('SELECT * FROM location_places WHERE id = ?').get(id) as PlaceRow;
}

export function updatePlace(db: LocationDb, placeId: number, body: Record<string, unknown>): PlaceRow {
  const existing = db.prepare('SELECT * FROM location_places WHERE id = ?').get(placeId) as PlaceRow | undefined;
  if (!existing) throw new LocationError(404, 'Place not found.', 'place_not_found');
  const data = validatePlaceInput(body, true);

  withTx(db, () => {
    db.prepare(
      "UPDATE location_places SET name = ?, icon = ?, color = ?, latitude = ?, longitude = ?, radius_m = ?, notify_on_arrive = ?, notify_on_leave = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?",
    ).run(
      data.name ?? existing.name,
      data.icon ?? existing.icon,
      data.color ?? existing.color,
      data.latitude ?? existing.latitude,
      data.longitude ?? existing.longitude,
      data.radius_m ?? existing.radius_m,
      data.notify_on_arrive ?? existing.notify_on_arrive,
      data.notify_on_leave ?? existing.notify_on_leave,
      placeId,
    );
  });

  return db.prepare('SELECT * FROM location_places WHERE id = ?').get(placeId) as PlaceRow;
}

export function deletePlace(db: LocationDb, placeId: number): void {
  const res = withTx(db, () => db.prepare('DELETE FROM location_places WHERE id = ?').run(placeId)) as { changes?: number };
  if (!res.changes) throw new LocationError(404, 'Place not found.', 'place_not_found');
}

export function getLocationHistory(
  db: LocationDb,
  params: { viewerUserId: number; viewerIsAdmin: boolean; targetUserId: number; hours?: number; limit?: number },
  now = new Date(),
) {
  const target = getHouseholdMember(db, params.targetUserId);
  if (!target) throw new LocationError(404, 'Household member not found.', 'member_not_found');

  const isSelf = params.targetUserId === params.viewerUserId;
  const adminViewingChild = params.viewerIsAdmin && target.family_role === 'child';

  if (!isSelf && !adminViewingChild) {
    const rule = db.prepare(
      'SELECT mode, expires_at FROM location_sharing_rules WHERE subject_user_id = ? AND viewer_user_id = ?',
    ).get(params.targetUserId, params.viewerUserId) as { mode: string; expires_at: string | null } | undefined;
    const mode = effectiveSharingMode(rule, now.toISOString());
    if (mode !== 'always' && mode !== 'temporary') {
      throw new LocationError(403, 'Location history is not shared with you.', 'history_not_shared');
    }
  }

  const maxHours = resolveRetentionDays(db) * 24;
  const hours = Math.max(1, Math.min(maxHours, Number(params.hours) || 24));
  const limit = Math.max(1, Math.min(500, Number(params.limit) || 200));
  const sinceIso = new Date(now.getTime() - hours * 3_600_000).toISOString();

  return db.prepare(
    'SELECT id, latitude, longitude, accuracy, battery, source, recorded_at FROM location_points WHERE user_id = ? AND recorded_at >= ? ORDER BY recorded_at DESC, id DESC LIMIT ?',
  ).all(params.targetUserId, sinceIso, limit);
}

export function getRecentPlaceEvents(db: LocationDb, viewerUserId: number, limit = 50, nowIso = new Date().toISOString()) {
  const rules = db.prepare(
    'SELECT subject_user_id, mode, expires_at FROM location_sharing_rules WHERE viewer_user_id = ?',
  ).all(viewerUserId) as { subject_user_id: number; mode: string; expires_at: string | null }[];
  const allowedSubjects = new Set<number>([viewerUserId]);
  for (const r of rules) {
    if (effectiveSharingMode(r, nowIso) !== 'never') allowedSubjects.add(r.subject_user_id);
  }

  const rows = db.prepare(
    'SELECT e.id, e.user_id, e.place_id, e.event_type, e.occurred_at, p.name AS place_name, p.icon AS place_icon, p.color AS place_color, u.display_name, u.username FROM location_place_events e JOIN location_places p ON p.id = e.place_id JOIN users u ON u.id = e.user_id WHERE ' + householdMemberSql('u') + ' ORDER BY e.occurred_at DESC, e.id DESC LIMIT ?',
  ).all(Math.max(1, Math.min(200, limit * 2))) as {
    id: number; user_id: number; place_id: number; event_type: string; occurred_at: string;
    place_name: string; place_icon: string; place_color: string;
    display_name: string | null; username: string;
  }[];

  return rows
    .filter((r) => allowedSubjects.has(r.user_id))
    .slice(0, limit)
    .map((r) => ({
      id: r.id,
      userId: r.user_id,
      displayName: r.display_name || r.username,
      placeId: r.place_id,
      placeName: r.place_name,
      placeIcon: r.place_icon,
      placeColor: r.place_color,
      eventType: r.event_type,
      occurredAt: r.occurred_at,
    }));
}

export function purgeLocationHistory(
  db: LocationDb,
  params: { actorUserId: number; actorIsAdmin: boolean; scope: 'self' | 'all' | 'expired'; targetUserId?: number },
): { pointsDeleted: number; eventsDeleted: number } {
  if (params.scope === 'expired') {
    if (!params.actorIsAdmin) throw new LocationError(403, 'Admin access required.', 'admin_required');
    return pruneExpiredLocationData(db);
  }
  if (params.scope === 'all') {
    if (!params.actorIsAdmin) throw new LocationError(403, 'Admin access required.', 'admin_required');
    return withTx(db, () => {
      const p = db.prepare('DELETE FROM location_points').run() as { changes?: number };
      const e = db.prepare('DELETE FROM location_place_events').run() as { changes?: number };
      db.prepare('DELETE FROM location_place_state').run();
      return { pointsDeleted: Number(p.changes || 0), eventsDeleted: Number(e.changes || 0) };
    });
  }
  const targetId = params.targetUserId ?? params.actorUserId;
  assertCanManageSubject(db, params.actorUserId, params.actorIsAdmin, targetId);
  return withTx(db, () => {
    const p = db.prepare('DELETE FROM location_points WHERE user_id = ?').run(targetId) as { changes?: number };
    const e = db.prepare('DELETE FROM location_place_events WHERE user_id = ?').run(targetId) as { changes?: number };
    db.prepare('DELETE FROM location_place_state WHERE user_id = ?').run(targetId);
    return { pointsDeleted: Number(p.changes || 0), eventsDeleted: Number(e.changes || 0) };
  });
}

export function listIngestTokens(db: LocationDb, subjectUserId: number) {
  return db.prepare(
    'SELECT id, user_id, label, token_prefix, last_used_at, created_at FROM location_ingest_tokens WHERE user_id = ? ORDER BY created_at DESC, id DESC',
  ).all(subjectUserId);
}

export function createIngestToken(
  db: LocationDb,
  params: { actorUserId: number; actorIsAdmin: boolean; subjectUserId: number; label?: string },
) {
  assertCanManageSubject(db, params.actorUserId, params.actorIsAdmin, params.subjectUserId);
  const label = (params.label || 'OwnTracks').trim().slice(0, 60) || 'OwnTracks';
  const generated = generateIngestToken();

  const id = withTx(db, () => {
    const res = db.prepare(
      'INSERT INTO location_ingest_tokens (user_id, label, token_hash, token_prefix, created_by) VALUES (?, ?, ?, ?, ?)',
    ).run(params.subjectUserId, label, generated.hash, generated.prefix, params.actorUserId);
    return Number((res as unknown as { lastInsertRowid: number | bigint }).lastInsertRowid);
  });

  return {
    id,
    userId: params.subjectUserId,
    label,
    token: generated.raw,
    tokenPrefix: generated.prefix,
  };
}

export function revokeIngestToken(
  db: LocationDb,
  params: { actorUserId: number; actorIsAdmin: boolean; tokenId: number },
): void {
  const row = db.prepare('SELECT id, user_id FROM location_ingest_tokens WHERE id = ?').get(params.tokenId) as
    | { id: number; user_id: number }
    | undefined;
  if (!row) throw new LocationError(404, 'Ingest token not found.', 'token_not_found');
  assertCanManageSubject(db, params.actorUserId, params.actorIsAdmin, row.user_id);
  withTx(db, () => {
    db.prepare('DELETE FROM location_ingest_tokens WHERE id = ?').run(params.tokenId);
  });
}

export function authenticateIngestToken(db: LocationDb, rawToken: string): { tokenId: number; userId: number } | null {
  if (!rawToken || rawToken.length < 16 || rawToken.length > 256) return null;
  const hash = hashIngestToken(rawToken);
  const row = db.prepare(
    'SELECT t.id, t.user_id FROM location_ingest_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ? AND ' + householdMemberSql('u'),
  ).get(hash) as { id: number; user_id: number } | undefined;
  if (!row) return null;
  db.prepare(
    "UPDATE location_ingest_tokens SET last_used_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?",
  ).run(row.id);
  return { tokenId: row.id, userId: row.user_id };
}

export const LOCATION_ERROR_TEXT: Readonly<Record<string, string>> = Object.freeze({
  invalid_coordinates: 'Valid latitude (-90..90) and longitude (-180..180) are required.',
  invalid_payload: 'Invalid location payload.',
  invalid_config: 'Invalid location configuration.',
  member_not_found: 'Household member not found.',
  child_admin_only: 'Only admins can manage location sharing for children.',
  self_only: 'You can only manage your own location sharing settings.',
  invalid_viewer: 'Invalid viewer for sharing rule.',
  viewer_not_found: 'Viewer is not a household member.',
  invalid_mode: 'Sharing mode must be never, always, temporary, or places_only.',
  invalid_place: 'Invalid place details.',
  place_not_found: 'Place not found.',
  history_not_shared: 'Location history is not shared with you.',
  admin_required: 'Admin access required.',
  token_not_found: 'Ingest token not found.',
  location_error: 'Location request failed.',
});
