/**
 * Leaflet map controller for Family Location Sharing.
 * Dynamically imports bundled 'leaflet' + CSS (zero runtime CDN).
 */
import type * as LeafletNS from 'leaflet';
import { el, formatRelativeTime, initials } from './dom.ts';

export interface MapMember {
  userId: number;
  displayName: string;
  avatarColor: string | null;
  sharingMode: string;
  location: {
    latitude: number;
    longitude: number;
    accuracy: number | null;
    battery: number | null;
    source: string;
    recordedAt: string;
  } | null;
  currentPlace: { id: number; name: string; color: string } | null;
  lastSeenAt: string | null;
}

export interface MapPlace {
  id: number;
  name: string;
  color: string;
  latitude: number;
  longitude: number;
  radius_m: number;
  notify_on_arrive: number;
  notify_on_leave: number;
}

export class LocationMapController {
  private L: typeof LeafletNS | null = null;
  private map: LeafletNS.Map | null = null;
  private layerGroup: LeafletNS.LayerGroup | null = null;
  private tileLayer: LeafletNS.TileLayer | null = null;
  private currentTileUrl = '';
  private fittedOnce = false;

  async mount(
    container: HTMLElement,
    center: readonly [number, number],
    tileUrl: string,
    onMapClick?: (lat: number, lon: number) => void,
  ): Promise<void> {
    if (!this.L) {
      const [leafletMod] = await Promise.all([
        import('leaflet'),
        // @ts-expect-error Vite CSS side-effect import
        import('leaflet/dist/leaflet.css'),
      ]);
      this.L = (leafletMod.default ?? leafletMod) as typeof LeafletNS;
    }
    const L = this.L;
    if (this.map) {
      this.map.remove();
      this.map = null;
    }
    this.map = L.map(container, { zoomControl: true }).setView([center[0], center[1]], 13);
    this.setTileUrl(tileUrl);
    this.layerGroup = L.layerGroup().addTo(this.map);
    if (onMapClick) {
      this.map.on('click', (e: LeafletNS.LeafletMouseEvent) => {
        onMapClick(Number(e.latlng.lat.toFixed(6)), Number(e.latlng.lng.toFixed(6)));
      });
    }
    setTimeout(() => this.map?.invalidateSize(), 50);
  }

  setTileUrl(tileUrl: string): void {
    if (!this.L || !this.map || this.currentTileUrl === tileUrl) return;
    if (this.tileLayer) this.tileLayer.remove();
    this.currentTileUrl = tileUrl;
    this.tileLayer = this.L.tileLayer(tileUrl, {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(this.map);
  }

  update(members: MapMember[], places: MapPlace[]): void {
    if (!this.L || !this.map || !this.layerGroup) return;
    const L = this.L;
    this.layerGroup.clearLayers();
    const bounds: [number, number][] = [];

    for (const place of places) {
      const circle = L.circle([place.latitude, place.longitude], {
        radius: place.radius_m,
        color: place.color || '#2563eb',
        fillColor: place.color || '#2563eb',
        fillOpacity: 0.14,
        weight: 2,
      });
      const popupEl = el('div', {}, [
        el('strong', { text: place.name }),
        el('div', { className: 'location-muted', text: 'Radius: ' + place.radius_m + 'm' }),
      ]);
      circle.bindPopup(popupEl);
      circle.addTo(this.layerGroup);
      bounds.push([place.latitude, place.longitude]);
    }

    for (const member of members) {
      if (!member.location) continue;
      const { latitude, longitude, accuracy, battery, source, recordedAt } = member.location;
      const markerEl = el('div', {
        className: 'location-marker',
        text: initials(member.displayName),
        style: { backgroundColor: member.avatarColor || '#2563eb' },
      });
      const icon = L.divIcon({
        html: markerEl,
        className: '',
        iconSize: [34, 34],
        iconAnchor: [17, 17],
      });
      const marker = L.marker([latitude, longitude], { icon });
      const details: string[] = [
        'Updated: ' + formatRelativeTime(recordedAt) + ' (' + source + ')',
      ];
      if (member.currentPlace) details.push('At: ' + member.currentPlace.name);
      if (battery !== null) details.push('Battery: ' + battery + '%');
      if (accuracy !== null) details.push('Accuracy: ~' + Math.round(accuracy) + 'm');

      const popupEl = el('div', {}, [
        el('strong', { text: member.displayName }),
        ...details.map((line) => el('div', { className: 'location-muted', text: line })),
      ]);
      marker.bindPopup(popupEl);
      marker.addTo(this.layerGroup);
      bounds.push([latitude, longitude]);
    }

    if (!this.fittedOnce && bounds.length > 0) {
      this.fittedOnce = true;
      if (bounds.length === 1) {
        this.map.setView(bounds[0], 14);
      } else {
        this.map.fitBounds(bounds, { padding: [40, 40], maxZoom: 15 });
      }
    }
  }

  focusPoint(lat: number, lon: number, zoom = 15): void {
    this.map?.setView([lat, lon], zoom);
  }

  destroy(): void {
    if (this.map) {
      this.map.remove();
      this.map = null;
      this.layerGroup = null;
      this.tileLayer = null;
      this.currentTileUrl = '';
      this.fittedOnce = false;
    }
  }
}
