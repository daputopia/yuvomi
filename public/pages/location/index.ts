import { clockText } from '/utils/date-format.ts';
/**
 * Page: Family Location Sharing
 * Purpose: FamilyWall-style opt-in location map, Family Places with arrival/departure
 *          alerts, per-viewer privacy controls (Never / Always / 1h / Places only),
 *          history & purge, and OwnTracks/Home Assistant background tracking setup.
 */
import { api } from '/api.js';
import { t } from '/i18n.js';
import { showToast } from '/utils/toast-show.ts';
import { el, formatRelativeTime, initials } from './dom.ts';
import { LocationMapController } from './map.ts';
import type { MapMember, MapPlace } from './map.ts';

type TabId = 'map' | 'places' | 'sharing' | 'tracking';

interface LocationUser {
  id?: number;
  role?: string;
  family_role?: string;
}

interface MemberData extends MapMember {
  username: string;
  role: string;
  familyRole: string | null;
  isSelf: boolean;
  expiresAt: string | null;
  battery: number | null;
}

interface SharingRule {
  viewerUserId: number;
  displayName: string;
  familyRole: string | null;
  avatarColor: string | null;
  mode: string;
  expiresAt: string | null;
}

interface PlaceEvent {
  id: number;
  displayName: string;
  placeName: string;
  eventType: string;
  occurredAt: string;
}

interface IngestToken {
  id: number;
  label: string;
  token_prefix: string;
  last_used_at: string | null;
  created_at: string;
}

interface LocationConfig {
  retentionDays: number;
  tileUrl: string;
  defaultCenter: [number, number];
}

interface PageState {
  isAdmin: boolean;
  isChild: boolean;
  activeTab: TabId;
  members: MemberData[];
  places: MapPlace[];
  config: LocationConfig;
  sharingSubjectId: number;
  sharingCanEdit: boolean;
  sharingRules: SharingRule[];
  events: PlaceEvent[];
  tokenSubjectId: number;
  tokens: IngestToken[];
  newlyCreatedToken: { token: string; label: string } | null;
  pickedCoords: { lat: number; lon: number } | null;
  watchId: number | null;
  signal?: AbortSignal;
  mapController: LocationMapController;
  loadOverview: () => Promise<void>;
  loadSharing: () => Promise<void>;
  loadTokens: () => Promise<void>;
  requestSingleShare: () => void;
  toggleLiveWatch: () => void;
  renderView: () => void;
}

function manageableSubjects(s: PageState): MemberData[] {
  if (!s.isAdmin) return s.members.filter((m) => m.isSelf);
  return s.members.filter((m) => m.isSelf || m.familyRole === 'child');
}

function buildMapTab(s: PageState): HTMLElement {
  const wrap = el('div', { className: 'location-list' });
  const toolbar = el('div', { className: 'location-toolbar' }, [
    el('button', { className: 'btn btn-primary', text: t('location.shareNow'), onClick: () => s.requestSingleShare() }),
    el('button', {
      className: s.watchId !== null ? 'btn btn-danger' : 'btn btn-secondary',
      text: s.watchId !== null ? t('location.liveTrackingStop') : t('location.liveTrackingStart'),
      onClick: () => s.toggleLiveWatch(),
    }),
    el('button', { className: 'btn btn-secondary', text: 'Refresh', onClick: () => { void s.loadOverview().then(() => s.renderView()); } }),
  ]);

  const mapHost = el('div', { className: 'location-map' });
  const mapWrap = el('div', { className: 'location-map-wrap' }, [mapHost]);

  const grid = el('div', { className: 'location-member-grid' }, s.members.map((m) => {
    const statusText = m.sharingMode === 'never'
      ? t('location.notSharing')
      : m.currentPlace
        ? 'At ' + m.currentPlace.name
        : m.location
          ? formatRelativeTime(m.location.recordedAt)
          : t('location.noLocationYet');
    const badgeText = m.isSelf
      ? 'You'
      : m.sharingMode === 'always'
        ? t('location.alwaysShare')
        : m.sharingMode === 'temporary'
          ? t('location.temporaryShare')
          : m.sharingMode === 'places_only'
            ? t('location.placesOnly')
            : t('location.neverShare');
    const metaParts: string[] = [];
    if (m.lastSeenAt && m.sharingMode !== 'never') metaParts.push('Seen ' + formatRelativeTime(m.lastSeenAt));
    if (m.battery !== null) metaParts.push(m.battery + '% battery');

    return el('div', {
      className: m.location ? 'location-card location-card--clickable' : 'location-card',
      onClick: () => {
        if (m.location) s.mapController.focusPoint(m.location.latitude, m.location.longitude, 15);
      },
    }, [
      el('div', { className: 'location-card__row' }, [
        el('div', { className: 'location-card__row' }, [
          el('span', { className: 'location-avatar', text: initials(m.displayName), style: { backgroundColor: m.avatarColor || '#2563eb' } }),
          el('strong', { text: m.displayName }),
        ]),
        el('span', { className: 'location-badge', text: badgeText }),
      ]),
      el('div', { text: statusText }),
      metaParts.length ? el('div', { className: 'location-muted', text: metaParts.join(' · ') }) : null,
    ]);
  }));

  const note = el('div', { className: 'location-notice', text: t('location.liveTrackingHint') + ' ' + t('location.tileNote') });
  wrap.append(toolbar, mapWrap, grid, note);

  void s.mapController.mount(mapHost, s.config.defaultCenter, s.config.tileUrl, (lat, lon) => {
    s.pickedCoords = { lat, lon };
    showToast('Picked ' + lat + ', ' + lon + ' for new place.', 'info');
  }).then(() => {
    if (!s.signal?.aborted) s.mapController.update(s.members, s.places);
  });

  return wrap;
}

function buildPlacesTab(s: PageState): HTMLElement {
  const wrap = el('div', { className: 'location-list' });
  if (!s.isChild) {
    const nameInput = el('input', { attrs: { type: 'text', placeholder: 'Home, School, Dance Studio…', required: 'true', maxlength: '80' } });
    const latInput = el('input', { attrs: { type: 'number', step: 'any', required: 'true', value: String(s.pickedCoords?.lat ?? s.config.defaultCenter[0]) } });
    const lonInput = el('input', { attrs: { type: 'number', step: 'any', required: 'true', value: String(s.pickedCoords?.lon ?? s.config.defaultCenter[1]) } });
    const radiusInput = el('input', { attrs: { type: 'number', min: '25', max: '5000', value: '150', required: 'true' } });
    const colorInput = el('input', { attrs: { type: 'color', value: '#2563eb' } });
    const arriveCheck = el('input', { attrs: { type: 'checkbox', checked: 'true' } });
    const leaveCheck = el('input', { attrs: { type: 'checkbox', checked: 'true' } });

    const form = el('form', {
      className: 'location-card',
      onSubmit: (e) => {
        e.preventDefault();
        void api.post('/location/places', {
          name: nameInput.value.trim(),
          latitude: Number(latInput.value),
          longitude: Number(lonInput.value),
          radius_m: Number(radiusInput.value),
          color: colorInput.value,
          notify_on_arrive: arriveCheck.checked,
          notify_on_leave: leaveCheck.checked,
        }).then(async () => {
          showToast('Family place saved.', 'success');
          await s.loadOverview();
          s.renderView();
        }).catch(() => showToast('Could not save place.', 'danger'));
      },
    }, [
      el('strong', { text: t('location.addPlace') }),
      el('div', { className: 'location-muted', text: t('location.pickOnMapHint') }),
      el('div', { className: 'location-form' }, [
        el('div', { className: 'location-field' }, [el('label', { text: t('location.placeName') }), nameInput]),
        el('div', { className: 'location-field' }, [el('label', { text: 'Latitude' }), latInput]),
        el('div', { className: 'location-field' }, [el('label', { text: 'Longitude' }), lonInput]),
        el('div', { className: 'location-field' }, [el('label', { text: t('location.placeRadius') }), radiusInput]),
        el('div', { className: 'location-field' }, [el('label', { text: 'Color' }), colorInput]),
      ]),
      el('div', { className: 'location-btn-row' }, [
        el('label', {}, [arriveCheck, ' ', t('location.notifyArrive')]),
        el('label', {}, [leaveCheck, ' ', t('location.notifyLeave')]),
      ]),
      el('div', { className: 'location-btn-row' }, [
        el('button', { className: 'btn btn-primary', text: t('location.savePlace'), attrs: { type: 'submit' } }),
        el('button', {
          className: 'btn btn-secondary',
          text: t('location.useMyLocation'),
          attrs: { type: 'button' },
          onClick: () => {
            if (!navigator.geolocation) return;
            navigator.geolocation.getCurrentPosition((pos) => {
              latInput.value = pos.coords.latitude.toFixed(6);
              lonInput.value = pos.coords.longitude.toFixed(6);
            });
          },
        }),
      ]),
    ]);
    wrap.append(form);
  }

  const listEl = el('div', { className: 'location-list' }, s.places.length
    ? s.places.map((p) => el('div', { className: 'location-row' }, [
        el('div', {}, [
          el('strong', { text: p.name }),
          el('div', {
            className: 'location-muted',
            text: p.latitude.toFixed(5) + ', ' + p.longitude.toFixed(5) + ' · ' + p.radius_m + 'm'
              + (p.notify_on_arrive ? ' · Arrive alert' : '') + (p.notify_on_leave ? ' · Leave alert' : ''),
          }),
        ]),
        !s.isChild
          ? el('button', {
              className: 'btn btn-danger',
              text: t('location.deletePlace'),
              onClick: () => {
                void api.delete('/location/places/' + p.id).then(async () => {
                  showToast('Place removed.', 'success');
                  await s.loadOverview();
                  s.renderView();
                });
              },
            })
          : null,
      ]))
    : [el('div', { className: 'location-notice', text: 'No Family Places yet. Add Home, School, Work, or Dance Studio to enable arrive/leave alerts.' })]);

  wrap.append(listEl);
  return wrap;
}

function buildSharingTab(s: PageState): HTMLElement {
  const wrap = el('div', { className: 'location-list' });
  const subjects = manageableSubjects(s);

  if (subjects.length > 1) {
    const sel = el('select', {
      onChange: () => {
        s.sharingSubjectId = Number(sel.value);
        void s.loadSharing().then(() => s.renderView());
      },
    }, subjects.map((subj) => el('option', {
      text: subj.displayName + (subj.familyRole === 'child' ? ' (Child)' : ' (You)'),
      attrs: { value: String(subj.userId), ...(subj.userId === s.sharingSubjectId ? { selected: 'true' } : {}) },
    })));
    wrap.append(el('div', { className: 'location-row' }, [el('strong', { text: t('location.manageFor') }), sel]));
  }

  if (!s.sharingCanEdit) {
    wrap.append(el('div', { className: 'location-notice', text: t('location.childCannotEdit') }));
  }

  const rulesCard = el('div', { className: 'location-card' }, [
    el('strong', { text: t('location.sharingMatrixTitle') }),
    el('div', { className: 'location-muted', text: t('location.sharingChildAdminNote') }),
    ...s.sharingRules.map((rule) => {
      const modeSelect = el('select', {
        attrs: s.sharingCanEdit ? {} : { disabled: 'true' },
        onChange: () => {
          void api.put('/location/sharing', {
            subject_user_id: s.sharingSubjectId,
            viewer_user_id: rule.viewerUserId,
            mode: modeSelect.value,
            duration_minutes: 60,
          }).then(async () => {
            showToast('Sharing updated.', 'success');
            await s.loadSharing();
            s.renderView();
          }).catch(() => showToast('Could not update sharing.', 'danger'));
        },
      }, [
        el('option', { text: 'Never (off)', attrs: { value: 'never', ...(rule.mode === 'never' ? { selected: 'true' } : {}) } }),
        el('option', { text: 'Always', attrs: { value: 'always', ...(rule.mode === 'always' ? { selected: 'true' } : {}) } }),
        el('option', { text: 'Temporary (1 hour)', attrs: { value: 'temporary', ...(rule.mode === 'temporary' ? { selected: 'true' } : {}) } }),
        el('option', { text: 'Places only (no raw GPS)', attrs: { value: 'places_only', ...(rule.mode === 'places_only' ? { selected: 'true' } : {}) } }),
      ]);
      return el('div', { className: 'location-row' }, [
        el('div', {}, [
          el('strong', { text: rule.displayName }),
          rule.expiresAt ? el('div', { className: 'location-muted', text: 'Expires ' + clockText(rule.expiresAt) }) : null,
        ]),
        modeSelect,
      ]);
    }),
  ]);

  const eventsCard = el('div', { className: 'location-card' }, [
    el('strong', { text: t('location.eventsTitle') }),
    ...(s.events.length
      ? s.events.map((ev) => el('div', { className: 'location-row' }, [
          el('span', { text: ev.displayName + (ev.eventType === 'arrive' ? ' arrived at ' : ' left ') + ev.placeName }),
          el('span', { className: 'location-muted', text: formatRelativeTime(ev.occurredAt) }),
        ]))
      : [el('div', { className: 'location-muted', text: 'No arrival or departure events recorded yet.' })]),
  ]);

  const purgeButtons: HTMLElement[] = [];
  if (!s.isChild) {
    purgeButtons.push(el('button', {
      className: 'btn btn-secondary',
      text: t('location.purgeSelf'),
      onClick: () => {
        void api.post('/location/purge', { scope: 'self', user_id: s.sharingSubjectId }).then(async () => {
          showToast('Location history purged.', 'success');
          await s.loadOverview();
          await s.loadSharing();
          s.renderView();
        });
      },
    }));
  }
  if (s.isAdmin) {
    purgeButtons.push(el('button', {
      className: 'btn btn-danger',
      text: t('location.purgeAll'),
      onClick: () => {
        void api.post('/location/purge', { scope: 'all' }).then(async () => {
          showToast('All household location history purged.', 'success');
          await s.loadOverview();
          await s.loadSharing();
          s.renderView();
        });
      },
    }));
  }

  const retentionCard = el('div', { className: 'location-card' }, [
    el('strong', { text: 'History retention & map tiles' }),
    el('div', { className: 'location-muted', text: 'Retention: ' + s.config.retentionDays + ' days. Older GPS points are automatically pruned.' }),
    purgeButtons.length ? el('div', { className: 'location-btn-row' }, purgeButtons) : null,
  ]);

  if (s.isAdmin) {
    const daysInput = el('input', { attrs: { type: 'number', min: '1', max: '90', value: String(s.config.retentionDays) } });
    const tileInput = el('input', { attrs: { type: 'url', value: s.config.tileUrl } });
    const cfgForm = el('form', {
      className: 'location-form',
      onSubmit: (e) => {
        e.preventDefault();
        void api.put('/location/config', {
          retention_days: Number(daysInput.value),
          tile_url: tileInput.value.trim(),
        }).then(async () => {
          showToast('Location settings saved.', 'success');
          await s.loadOverview();
          s.renderView();
        }).catch(() => showToast('Invalid settings.', 'danger'));
      },
    }, [
      el('div', { className: 'location-field' }, [el('label', { text: t('location.retentionDays') }), daysInput]),
      el('div', { className: 'location-field' }, [el('label', { text: t('location.tileUrlLabel') }), tileInput]),
      el('button', { className: 'btn btn-primary', text: t('location.saveSettings'), attrs: { type: 'submit' } }),
    ]);
    retentionCard.append(cfgForm);
  }

  wrap.append(rulesCard, eventsCard, retentionCard);
  return wrap;
}

function buildTrackingTab(s: PageState): HTMLElement {
  const wrap = el('div', { className: 'location-list' });
  if (s.isChild) {
    wrap.append(el('div', { className: 'location-notice', text: t('location.childCannotEdit') }));
    return wrap;
  }

  const origin = window.location.origin;
  const sampleToken = s.newlyCreatedToken?.token || '<YOUR_TOKEN>';
  const endpointUrl = origin + '/api/v1/location/ingest?token=' + sampleToken;

  const subjects = manageableSubjects(s);
  if (subjects.length > 1) {
    const sel = el('select', {
      onChange: () => {
        s.tokenSubjectId = Number(sel.value);
        s.newlyCreatedToken = null;
        void s.loadTokens().then(() => s.renderView());
      },
    }, subjects.map((subj) => el('option', {
      text: subj.displayName + (subj.familyRole === 'child' ? ' (Child)' : ' (You)'),
      attrs: { value: String(subj.userId), ...(subj.userId === s.tokenSubjectId ? { selected: 'true' } : {}) },
    })));
    wrap.append(el('div', { className: 'location-row' }, [el('strong', { text: 'Manage tokens for' }), sel]));
  }

  const labelInput = el('input', { attrs: { type: 'text', placeholder: "David's Android (OwnTracks)", maxlength: '60' } });
  wrap.append(el('form', {
    className: 'location-card',
    onSubmit: (e) => {
      e.preventDefault();
      void api.post('/location/tokens', {
        subject_user_id: s.tokenSubjectId,
        label: labelInput.value.trim() || 'OwnTracks',
      }).then(async (res: { token: string; label: string }) => {
        s.newlyCreatedToken = { token: res.token, label: res.label };
        labelInput.value = '';
        showToast('Ingest token created.', 'success');
        await s.loadTokens();
        s.renderView();
      }).catch(() => showToast('Could not create token.', 'danger'));
    },
  }, [
    el('strong', { text: t('location.tokensTitle') }),
    el('div', { className: 'location-form' }, [
      el('div', { className: 'location-field' }, [el('label', { text: t('location.tokenLabel') }), labelInput]),
      el('button', { className: 'btn btn-primary', text: t('location.createToken'), attrs: { type: 'submit' } }),
    ]),
  ]));

  if (s.newlyCreatedToken) {
    const rawTok = s.newlyCreatedToken.token;
    wrap.append(el('div', { className: 'location-card' }, [
      el('strong', { text: t('location.tokenCreatedOnce') }),
      el('div', { className: 'location-code', text: endpointUrl }),
      el('div', { className: 'location-btn-row' }, [
        el('button', { className: 'btn btn-secondary', text: 'Copy OwnTracks URL', onClick: () => { if (!navigator.clipboard) { showToast('Clipboard unavailable.', 'danger'); return; } void navigator.clipboard.writeText(endpointUrl).then(() => showToast('Copied URL.', 'success')); } }),
        el('button', { className: 'btn btn-secondary', text: 'Copy raw token', onClick: () => { if (!navigator.clipboard) { showToast('Clipboard unavailable.', 'danger'); return; } void navigator.clipboard.writeText(rawTok).then(() => showToast('Copied token.', 'success')); } }),
      ]),
    ]));
  }

  wrap.append(el('div', { className: 'location-card' }, [
    el('strong', { text: 'Active tokens' }),
    ...(s.tokens.length
      ? s.tokens.map((tok) => el('div', { className: 'location-row' }, [
          el('div', {}, [
            el('strong', { text: tok.label }),
            el('div', { className: 'location-muted', text: tok.token_prefix + '… · Last used: ' + formatRelativeTime(tok.last_used_at) }),
          ]),
          el('button', {
            className: 'btn btn-danger',
            text: t('location.revoke'),
            onClick: () => {
              void api.delete('/location/tokens/' + tok.id).then(async () => {
                showToast('Token revoked.', 'success');
                await s.loadTokens();
                s.renderView();
              });
            },
          }),
        ]))
      : [el('div', { className: 'location-muted', text: 'No ingest tokens yet.' })]),
  ]));

  const haSnippet = [
    'rest_command:',
    '  yuvomi_location:',
    '    url: "' + origin + '/api/v1/location/ingest"',
    '    method: POST',
    '    headers:',
    '      Authorization: "Bearer ' + sampleToken + '"',
    '      Content-Type: "application/json"',
    '    payload: \'{"latitude": {{ latitude }}, "longitude": {{ longitude }}, "gps_accuracy": {{ accuracy | default(0) }}, "battery_level": {{ battery | default(100) }}}\'',
  ].join('\n');

  wrap.append(
    el('div', { className: 'location-card' }, [
      el('strong', { text: t('location.owntracksGuideTitle') }),
      el('div', { className: 'location-muted', text: '1. Install the free OwnTracks app on Android (Play Store / F-Droid) or iOS.' }),
      el('div', { className: 'location-muted', text: '2. Open Preferences -> Connection -> Mode and choose HTTP.' }),
      el('div', { className: 'location-muted', text: '3. Set Host URL to:' }),
      el('div', { className: 'location-code', text: endpointUrl }),
      el('div', { className: 'location-muted', text: '4. Or omit ?token=... and use HTTP Basic Auth with any username and your token as Password.' }),
      el('div', { className: 'location-muted', text: '5. Keep Tailscale connected so your phone can reach Yuvomi in the background.' }),
    ]),
    el('div', { className: 'location-card' }, [
      el('strong', { text: t('location.haGuideTitle') }),
      el('div', { className: 'location-code', text: haSnippet }),
    ]),
  );

  return wrap;
}

export async function render(
  container: HTMLElement,
  { signal, user }: { signal?: AbortSignal; user?: LocationUser | null } = {},
): Promise<void> {
  const currentUserId = Number(user?.id || 0);
  const isAdmin = user?.role === 'admin';
  const isChild = user?.family_role === 'child' && !isAdmin;
  const root = el('div', { className: 'location-page app-page app-page--full' });
  root.dataset.composition = 'full';
  container.replaceChildren(root);

  let lastReportedAt = 0;

  const s: PageState = {
    isAdmin,
    isChild,
    activeTab: 'map',
    members: [],
    places: [],
    config: { retentionDays: 7, tileUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', defaultCenter: [43.82, -79.12] },
    sharingSubjectId: currentUserId,
    sharingCanEdit: !isChild,
    sharingRules: [],
    events: [],
    tokenSubjectId: currentUserId,
    tokens: [],
    newlyCreatedToken: null,
    pickedCoords: null,
    watchId: null,
    signal,
    mapController: new LocationMapController(),
    async loadOverview() {
      const data = await api.get('/location/members') as { members: MemberData[]; places: MapPlace[]; config: LocationConfig };
      if (signal?.aborted) return;
      s.members = data.members || [];
      s.places = data.places || [];
      if (data.config) s.config = data.config;
    },
    async loadSharing() {
      const [shareRes, evRes] = await Promise.all([
        api.get('/location/sharing?subject_id=' + s.sharingSubjectId) as Promise<{ canEdit: boolean; rules: SharingRule[] }>,
        api.get('/location/events?limit=30') as Promise<{ events: PlaceEvent[] }>,
      ]);
      if (signal?.aborted) return;
      s.sharingCanEdit = Boolean(shareRes.canEdit);
      s.sharingRules = shareRes.rules || [];
      s.events = evRes.events || [];
    },
    async loadTokens() {
      if (isChild) { s.tokens = []; return; }
      const res = await api.get('/location/tokens?subject_id=' + s.tokenSubjectId) as { tokens: IngestToken[] };
      if (signal?.aborted) return;
      s.tokens = res.tokens || [];
    },
    requestSingleShare() {
      if (!navigator.geolocation) { showToast('Geolocation is not supported in this browser.', 'danger'); return; }
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          void api.post('/location/report', {
            latitude: pos.coords.latitude,
            longitude: pos.coords.longitude,
            accuracy: Number.isFinite(pos.coords.accuracy) ? pos.coords.accuracy : null,
          }).then(async () => {
            lastReportedAt = Date.now();
            await s.loadOverview();
            showToast('Location updated.', 'success');
            s.renderView();
          }).catch(() => showToast('Could not save location.', 'danger'));
        },
        () => showToast('Location unavailable.', 'danger'),
        { enableHighAccuracy: true, timeout: 15_000 },
      );
    },
    toggleLiveWatch() {
      if (s.watchId !== null) {
        navigator.geolocation?.clearWatch(s.watchId);
        s.watchId = null;
        showToast('Live in-app sharing stopped.', 'info');
        s.renderView();
        return;
      }
      if (!navigator.geolocation) { showToast('Geolocation is not supported in this browser.', 'danger'); return; }
      s.watchId = navigator.geolocation.watchPosition(
        (pos) => {
          if (Date.now() - lastReportedAt < 15_000) return;
          lastReportedAt = Date.now();
          void api.post('/location/report', {
            latitude: pos.coords.latitude,
            longitude: pos.coords.longitude,
            accuracy: Number.isFinite(pos.coords.accuracy) ? pos.coords.accuracy : null,
          }).then(() => s.loadOverview()).then(() => { if (s.activeTab === 'map') s.mapController.update(s.members, s.places); }).catch(() => { /* ignore transient */ });
        },
        () => {
          showToast('Live tracking error.', 'danger');
          if (s.watchId !== null) navigator.geolocation?.clearWatch(s.watchId);
          s.watchId = null;
          s.renderView();
        },
        { enableHighAccuracy: true, maximumAge: 10_000 },
      );
      showToast('Live sharing active while this page stays open.', 'success');
      s.renderView();
    },
    renderView() {
      const tabs: { id: TabId; label: string }[] = [
        { id: 'map', label: t('location.tabMap') },
        { id: 'places', label: t('location.tabPlaces') },
        { id: 'sharing', label: t('location.tabSharing') },
        { id: 'tracking', label: t('location.tabTracking') },
      ];
      const header = el('div', { className: 'location-header' }, [
        el('div', { className: 'location-header__titles' }, [
          el('h1', { text: t('location.title') }),
          el('p', { className: 'location-header__subtitle', text: t('location.subtitle') }),
        ]),
      ]);
      const tabBar = el('div', { className: 'location-tabs' }, tabs.map((tab) => el('button', {
        className: s.activeTab === tab.id ? 'location-tab location-tab--active' : 'location-tab',
        text: tab.label,
        onClick: () => {
          if (s.activeTab === tab.id) return;
          if (s.activeTab === 'map') s.mapController.destroy();
          s.activeTab = tab.id;
          if (tab.id === 'sharing') void s.loadSharing().then(() => s.renderView());
          else if (tab.id === 'tracking') void s.loadTokens().then(() => s.renderView());
          else s.renderView();
        },
      })));
      const body = s.activeTab === 'map'
        ? buildMapTab(s)
        : s.activeTab === 'places'
          ? buildPlacesTab(s)
          : s.activeTab === 'sharing'
            ? buildSharingTab(s)
            : buildTrackingTab(s);
      root.replaceChildren(header, tabBar, body);
    },
  };

  signal?.addEventListener('abort', () => {
    if (s.watchId !== null) navigator.geolocation?.clearWatch(s.watchId);
    s.mapController.destroy();
  });

  await s.loadOverview();
  if (signal?.aborted) return;
  s.renderView();
}
