// @ts-nocheck
/**
 * End-to-end HTTP tests for Family Location Sharing:
 * - Default disabled module behavior (503 on ingest)
 * - Enabling module via preferences
 * - Token auth (Bearer, Basic, ?token=, 401 on invalid)
 * - OwnTracks HTTP mode ([] ack) and Home Assistant webhook payload
 * - Family Places, geofence arrive/leave events, /members, /history, /purge
 * - CSP header includes tile.openstreetmap.org
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from './server-ready.js';

describe('Location Sharing HTTP end-to-end', () => {
  test('exercises full OwnTracks, Home Assistant, Places, and privacy HTTP flow', async () => {
    const { baseUrl } = await startTestServer({ name: 'location-http' });

    // 1. Setup admin account David
    const setup = await fetch(baseUrl + '/api/v1/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'david', password: 'TestPassword123!', display_name: 'David' }),
    });
    assert.equal(setup.status, 201);
    const login = await fetch(baseUrl + '/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'david', password: 'TestPassword123!' }),
    });
    assert.equal(login.status, 200);
    const loginBody = await login.json();
    const cookies = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const csrf = loginBody.csrfToken || (cookies.match(/csrf[^=]*=([^;]+)/i) || [])[1] || '';
    const authHeaders = { 'Content-Type': 'application/json', Cookie: cookies, 'X-CSRF-Token': csrf };

    // 2. Location module is disabled by default
    const prefs = await (await fetch(baseUrl + '/api/v1/preferences', { headers: { Cookie: cookies } })).json();
    assert.ok(prefs.data.disabled_modules.includes('location'));

    // 3. Create ingest token -> ingest returns 503 while module is disabled
    const tokRes = await fetch(baseUrl + '/api/v1/location/tokens', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ label: 'David Pixel' }),
    });
    assert.equal(tokRes.status, 201);
    const { token } = await tokRes.json();
    assert.ok(token.startsWith('ylv_'));

    const disabledIngest = await fetch(baseUrl + '/api/v1/location/ingest?token=' + encodeURIComponent(token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ _type: 'location', lat: 43.82, lon: -79.12, acc: 10, batt: 88, tst: 1798800000 }),
    });
    assert.equal(disabledIngest.status, 503);

    // 4. Enable location module via preferences
    const nextDisabled = prefs.data.disabled_modules.filter((m) => m !== 'location');
    const putPref = await fetch(baseUrl + '/api/v1/preferences', {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ disabled_modules: nextDisabled }),
    });
    assert.equal(putPref.status, 200);

    // 5. Invalid token returns 401
    const badTok = await fetch(baseUrl + '/api/v1/location/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ylv_wrong_token_00000000' },
      body: JSON.stringify({ latitude: 43.82, longitude: -79.12 }),
    });
    assert.equal(badTok.status, 401);

    // 6. Create Family Place (Home in Pickering)
    const placeRes = await fetch(baseUrl + '/api/v1/location/places', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'Home', latitude: 43.82, longitude: -79.12, radius_m: 150 }),
    });
    assert.equal(placeRes.status, 201);

    // 7. OwnTracks HTTP mode via Basic Auth (outside Home to init state)
    const basic = Buffer.from('david:' + token).toString('base64');
    const ot1 = await fetch(baseUrl + '/api/v1/location/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + basic },
      body: JSON.stringify({ _type: 'location', lat: 43.83, lon: -79.12, acc: 12, batt: 91, tst: 1798800000 }),
    });
    assert.equal(ot1.status, 200);
    assert.deepEqual(await ot1.json(), []);

    // 8. Home Assistant webhook via Bearer Auth (arriving at Home)
    const ha = await fetch(baseUrl + '/api/v1/location/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ latitude: 43.82, longitude: -79.12, gps_accuracy: 10, battery_level: 89 }),
    });
    assert.equal(ha.status, 200);
    const haBody = await ha.json();
    assert.equal(haBody.ok, true);
    assert.equal(haBody.transitions.length, 1);
    assert.equal(haBody.transitions[0].eventType, 'arrive');
    assert.equal(haBody.transitions[0].placeName, 'Home');

    // 9. Verify /members, /history, /events, /purge
    const membersData = await (await fetch(baseUrl + '/api/v1/location/members', { headers: { Cookie: cookies } })).json();
    assert.equal(membersData.members[0].currentPlace.name, 'Home');
    assert.equal(membersData.members[0].battery, 89);

    const histData = await (await fetch(baseUrl + '/api/v1/location/history?hours=24', { headers: { Cookie: cookies } })).json();
    assert.equal(histData.points.length, 2);

    const evData = await (await fetch(baseUrl + '/api/v1/location/events', { headers: { Cookie: cookies } })).json();
    assert.equal(evData.events.length, 1);
    assert.equal(evData.events[0].eventType, 'arrive');

    const purgeRes = await fetch(baseUrl + '/api/v1/location/purge', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ scope: 'self' }),
    });
    assert.equal(purgeRes.status, 200);
    const purgeBody = await purgeRes.json();
    assert.equal(purgeBody.pointsDeleted, 2);

    // 10. CSP header allows tile.openstreetmap.org
    const homeHtml = await fetch(baseUrl + '/');
    const csp = homeHtml.headers.get('content-security-policy') || '';
    assert.match(csp, /tile\.openstreetmap\.org/);
  });
});
