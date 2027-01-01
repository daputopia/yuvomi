// @ts-nocheck
/**
 * Tests: Family Location Sharing (unit + DB/privacy + geofence notifications + OwnTracks/HA ingest)
 * Run: node --test test/test-location.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import Database from '../server/utils/sqlite-driver.js';
import { migrate } from '../server/db/migrate.ts';
import { householdDisabledModules } from '../server/services/household-modules.js';
import {
  LocationError,
  authenticateIngestToken,
  createIngestToken,
  createPlace,
  deletePlace,
  effectiveSharingMode,
  evaluateGeofenceTransition,
  getLocationConfig,
  getLocationHistory,
  getRecentPlaceEvents,
  getSharingRulesForSubject,
  haversineMeters,
  listFamilyLocations,
  listIngestTokens,
  listPlaces,
  notifyPlaceTransitions,
  parseIngestPayload,
  purgeLocationHistory,
  recordLocationPoint,
  revokeIngestToken,
  setSharingRule,
  updateLocationConfig,
  updatePlace,
} from '../server/services/location.ts';

function createTestDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

function seedFamily(db) {
  const ins = db.prepare(
    "INSERT INTO users (username, password_hash, role, display_name, family_role, avatar_color) VALUES (?, 'hash', ?, ?, ?, ?)",
  );
  const david = Number(ins.run('david', 'admin', 'David', 'dad', '#2563eb').lastInsertRowid);
  const kim = Number(ins.run('kim', 'member', 'Kim', 'mom', '#db2777').lastInsertRowid);
  const lucia = Number(ins.run('lucia', 'member', 'Lucia', 'child', '#16a34a').lastInsertRowid);
  return { david, kim, lucia };
}

function enableLocationModule(db) {
  const disabled = [...householdDisabledModules(db)].filter((m) => m !== 'location');
  db.prepare("UPDATE sync_config SET value = ? WHERE key = 'disabled_modules'").run(JSON.stringify(disabled));
}

describe('Location geometry & geofence transitions', () => {
  test('haversineMeters computes accurate distances', () => {
    assert.equal(haversineMeters(43.82, -79.12, 43.82, -79.12), 0);
    // ~0.001 deg latitude is ~111 meters
    const dShort = haversineMeters(43.82, -79.12, 43.821, -79.12);
    assert.ok(dShort > 105 && dShort < 118, `expected ~111m, got ${dShort}`);
    // Pickering to downtown Toronto (~30-35 km)
    const dToronto = haversineMeters(43.82, -79.12, 43.6532, -79.3832);
    assert.ok(dToronto > 25_000 && dToronto < 35_000, `expected ~28km, got ${dToronto}`);
  });

  test('evaluateGeofenceTransition applies hysteresis on leave', () => {
    assert.equal(evaluateGeofenceTransition({ wasInside: false, distanceMeters: 120, radiusMeters: 150, accuracyMeters: 10 }), 'arrive');
    assert.equal(evaluateGeofenceTransition({ wasInside: true, distanceMeters: 140, radiusMeters: 150, accuracyMeters: 10 }), null);
    // 165m is outside 150m radius, but within 150 + 25m min hysteresis buffer -> no spurious leave
    assert.equal(evaluateGeofenceTransition({ wasInside: true, distanceMeters: 165, radiusMeters: 150, accuracyMeters: 10 }), null);
    // 180m exceeds 150 + 25m -> leave
    assert.equal(evaluateGeofenceTransition({ wasInside: true, distanceMeters: 180, radiusMeters: 150, accuracyMeters: 10 }), 'leave');
    // Already outside -> null
    assert.equal(evaluateGeofenceTransition({ wasInside: false, distanceMeters: 200, radiusMeters: 150, accuracyMeters: 10 }), null);
  });
});

describe('OwnTracks & Home Assistant payload parsing', () => {
  test('parses OwnTracks _type=location payload', () => {
    const res = parseIngestPayload({
      _type: 'location',
      lat: 43.8205,
      lon: -79.1201,
      acc: 12,
      batt: 84,
      tst: 1798800000,
    });
    assert.equal(res.kind, 'location');
    assert.equal(res.source, 'owntracks');
    assert.equal(res.isOwnTracks, true);
    assert.equal(res.latitude, 43.8205);
    assert.equal(res.longitude, -79.1201);
    assert.equal(res.accuracy, 12);
    assert.equal(res.battery, 84);
    assert.equal(res.recordedAt, new Date(1798800000 * 1000).toISOString());
  });

  test('parses OwnTracks _type=transition and ignores non-location types cleanly', () => {
    const tr = parseIngestPayload({ _type: 'transition', lat: 43.82, lon: -79.12, event: 'enter', desc: 'Home', tst: 1798800100 });
    assert.equal(tr.kind, 'location');
    assert.equal(tr.isOwnTracks, true);

    const lwt = parseIngestPayload({ _type: 'lwt', tst: 1798800200 });
    assert.equal(lwt.kind, 'ignored');
    assert.equal(lwt.isOwnTracks, true);
    assert.equal(lwt.type, 'lwt');
  });

  test('parses Home Assistant device_tracker/webhook payload', () => {
    const ha = parseIngestPayload({
      latitude: 43.821,
      longitude: -79.119,
      gps_accuracy: 18.5,
      battery_level: 72,
      timestamp: '2027-01-01T15:00:00Z',
    });
    assert.equal(ha.kind, 'location');
    assert.equal(ha.source, 'homeassistant');
    assert.equal(ha.isOwnTracks, false);
    assert.equal(ha.accuracy, 18.5);
    assert.equal(ha.battery, 72);
    assert.equal(ha.recordedAt, '2027-01-01T15:00:00.000Z');
  });

  test('rejects invalid coordinates and malformed payloads', () => {
    assert.throws(() => parseIngestPayload({ lat: 95, lon: -79 }), LocationError);
    assert.throws(() => parseIngestPayload({ lat: 43 }), LocationError);
    assert.throws(() => parseIngestPayload(null), LocationError);
  });
});

describe('Privacy, sharing rules, places, notifications, retention, and tokens', () => {
  test('ships disabled by default in migration 0336', () => {
    const db = createTestDb();
    assert.equal(householdDisabledModules(db).has('location'), true);
  });

  test('enforces opt-in sharing modes (never, places_only, temporary, always)', () => {
    const db = createTestDb();
    const { david, kim } = seedFamily(db);
    enableLocationModule(db);

    createPlace(db, david, { name: 'Home', latitude: 43.82, longitude: -79.12, radius_m: 150 });
    recordLocationPoint(db, { userId: david, latitude: 43.82, longitude: -79.12, battery: 90, source: 'pwa' });

    // Default: opt-in -> Kim sees 'never', no coords, no place
    let view = listFamilyLocations(db, kim);
    let davidView = view.find((m) => m.userId === david);
    assert.equal(davidView.sharingMode, 'never');
    assert.equal(davidView.location, null);
    assert.equal(davidView.currentPlace, null);
    assert.throws(() => getLocationHistory(db, { viewerUserId: kim, viewerIsAdmin: false, targetUserId: david }), LocationError);

    // places_only -> Kim sees currentPlace ('Home') but NO raw coordinates and NO history
    setSharingRule(db, { actorUserId: david, actorIsAdmin: true, subjectUserId: david, viewerUserId: kim, mode: 'places_only' });
    view = listFamilyLocations(db, kim);
    davidView = view.find((m) => m.userId === david);
    assert.equal(davidView.sharingMode, 'places_only');
    assert.equal(davidView.location, null);
    assert.equal(davidView.currentPlace?.name, 'Home');
    assert.throws(() => getLocationHistory(db, { viewerUserId: kim, viewerIsAdmin: false, targetUserId: david }), LocationError);

    // temporary (1h) -> visible now, hidden after expiry
    const t0 = new Date('2027-01-01T12:00:00Z');
    setSharingRule(db, { actorUserId: david, actorIsAdmin: true, subjectUserId: david, viewerUserId: kim, mode: 'temporary', durationMinutes: 60 }, t0);
    const activeView = listFamilyLocations(db, kim, '2027-01-01T12:30:00Z').find((m) => m.userId === david);
    assert.equal(activeView.sharingMode, 'temporary');
    assert.equal(activeView.location?.latitude, 43.82);

    const expiredView = listFamilyLocations(db, kim, '2027-01-01T13:05:00Z').find((m) => m.userId === david);
    assert.equal(expiredView.sharingMode, 'never');
    assert.equal(expiredView.location, null);
    assert.equal(effectiveSharingMode({ mode: 'temporary', expires_at: '2027-01-01T13:00:00Z' }, '2027-01-01T13:05:00Z'), 'never');

    // always -> full coordinates + history
    setSharingRule(db, { actorUserId: david, actorIsAdmin: true, subjectUserId: david, viewerUserId: kim, mode: 'always' });
    const hist = getLocationHistory(db, { viewerUserId: kim, viewerIsAdmin: false, targetUserId: david, hours: 24 });
    assert.equal(hist.length, 1);
  });

  test('children sharing and tokens are managed exclusively by admins', () => {
    const db = createTestDb();
    const { david, kim, lucia } = seedFamily(db);

    // Lucia (child) cannot edit her own rules
    assert.throws(
      () => setSharingRule(db, { actorUserId: lucia, actorIsAdmin: false, subjectUserId: lucia, viewerUserId: kim, mode: 'always' }),
      (err) => err instanceof LocationError && err.status === 403 && err.reason === 'child_admin_only',
    );
    // Kim (non-admin adult) cannot edit Lucia's rules
    assert.throws(
      () => setSharingRule(db, { actorUserId: kim, actorIsAdmin: false, subjectUserId: lucia, viewerUserId: kim, mode: 'always' }),
      (err) => err instanceof LocationError && err.status === 403 && err.reason === 'child_admin_only',
    );
    // David (admin) CAN edit Lucia's rules and inspect them
    setSharingRule(db, { actorUserId: david, actorIsAdmin: true, subjectUserId: lucia, viewerUserId: kim, mode: 'always' });
    const rules = getSharingRulesForSubject(db, lucia);
    assert.equal(rules.find((r) => r.viewerUserId === kim)?.mode, 'always');
  });

  test('geofence arrive/leave notifications respect sharing rules and module toggle', async () => {
    const db = createTestDb();
    const { david, kim, lucia } = seedFamily(db);
    enableLocationModule(db);

    const home = createPlace(db, david, { name: 'Home', latitude: 43.82, longitude: -79.12, radius_m: 150, notify_on_arrive: 1, notify_on_leave: 1 });
    assert.equal(listPlaces(db).length, 1);
    updatePlace(db, home.id, { name: 'Pickering Home' });

    // David shares places_only with Kim, never with Lucia
    setSharingRule(db, { actorUserId: david, actorIsAdmin: true, subjectUserId: david, viewerUserId: kim, mode: 'places_only' });

    // First point outside initializes state without firing alerts
    const p1 = recordLocationPoint(db, { userId: david, latitude: 43.83, longitude: -79.12, source: 'owntracks' });
    assert.equal(p1.transitions.length, 0);

    // Move inside Pickering Home -> 'arrive'
    const p2 = recordLocationPoint(db, { userId: david, latitude: 43.82, longitude: -79.12, source: 'owntracks' });
    assert.equal(p2.transitions.length, 1);
    assert.equal(p2.transitions[0].eventType, 'arrive');

    const sent = [];
    const mockSend = async (_db, userId, msg) => { sent.push({ userId, msg }); };
    const countArrive = await notifyPlaceTransitions(db, david, p2.transitions, { sendNotice: mockSend });
    assert.equal(countArrive, 1);
    assert.equal(sent[0].userId, kim);
    assert.match(sent[0].msg.payload.body, /David arrived at Pickering Home/);

    // Move away (~1.1 km) -> 'leave'
    const p3 = recordLocationPoint(db, { userId: david, latitude: 43.83, longitude: -79.12, source: 'owntracks' });
    assert.equal(p3.transitions.length, 1);
    assert.equal(p3.transitions[0].eventType, 'leave');
    await notifyPlaceTransitions(db, david, p3.transitions, { sendNotice: mockSend });
    assert.equal(sent.length, 2);
    assert.match(sent[1].msg.payload.body, /David left Pickering Home/);

    // Recent events visible to Kim, NOT to Lucia
    assert.equal(getRecentPlaceEvents(db, kim).length, 2);
    assert.equal(getRecentPlaceEvents(db, lucia).length, 0);

    deletePlace(db, home.id);
    assert.equal(listPlaces(db).length, 0);
  });

  test('retention pruning, purge, config, and per-member ingest tokens', () => {
    const db = createTestDb();
    const { david, kim } = seedFamily(db);

    const cfg = updateLocationConfig(db, { retentionDays: 7, tileUrl: 'https://tiles.example.org/{z}/{x}/{y}.png' });
    assert.equal(cfg.retentionDays, 7);
    assert.equal(getLocationConfig(db).tileUrl, 'https://tiles.example.org/{z}/{x}/{y}.png');

    // Insert an old point (10 days ago) and a fresh point -> old point gets pruned automatically
    const now = new Date('2027-01-10T12:00:00Z');
    db.prepare(
      "INSERT INTO location_points (user_id, latitude, longitude, source, recorded_at) VALUES (?, 43.82, -79.12, 'pwa', '2026-12-25T12:00:00Z')",
    ).run(david);
    recordLocationPoint(db, { userId: david, latitude: 43.82, longitude: -79.12, source: 'pwa', recordedAt: now.toISOString() }, now);
    const remaining = db.prepare('SELECT COUNT(*) AS c FROM location_points WHERE user_id = ?').get(david);
    assert.equal(Number(remaining.c), 1);

    // Purge self
    const purged = purgeLocationHistory(db, { actorUserId: david, actorIsAdmin: true, scope: 'self' });
    assert.equal(purged.pointsDeleted, 1);

    // Non-admin cannot purge all
    assert.throws(
      () => purgeLocationHistory(db, { actorUserId: kim, actorIsAdmin: false, scope: 'all' }),
      (err) => err instanceof LocationError && err.status === 403,
    );

    // Ingest token lifecycle
    const created = createIngestToken(db, { actorUserId: david, actorIsAdmin: true, subjectUserId: david, label: 'Pixel 9' });
    assert.ok(created.token.startsWith('ylv_'));
    assert.equal(listIngestTokens(db, david).length, 1);

    const auth = authenticateIngestToken(db, created.token);
    assert.equal(auth?.userId, david);
    assert.equal(authenticateIngestToken(db, 'ylv_invalid_token_value_12345'), null);

    revokeIngestToken(db, { actorUserId: david, actorIsAdmin: true, tokenId: created.id });
    assert.equal(authenticateIngestToken(db, created.token), null);
  });
});
