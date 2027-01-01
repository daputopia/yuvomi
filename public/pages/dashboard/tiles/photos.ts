/**
 * Dashboard tile: Family Wall (optional home-feed card showing latest uploads)
 */

import { html } from 'lit-html';
import { t } from '/i18n.js';
import { safeUrl } from '/utils/safe-url.ts';
import { tileSpan } from '../tile-grid.ts';
import { widgetEmpty, widgetHeader } from '../tile-parts.ts';

export interface RecentPhotoSummary {
  id: number;
  caption: string;
  original_filename: string;
  thumb_url: string;
  uploader_name: string;
  album_name?: string;
}

export function renderPhotosWidget(items: RecentPhotoSummary[] = [], size = '2x2') {
  const photos = Array.isArray(items) ? items.slice(0, 6) : [];
  const span = tileSpan(() => ({ body: photos.length > 0 ? 184 : 72 }), size);

  return html`
    <div class="widget-card widget-photos" ${span}>
      ${widgetHeader('photos', t('photos.familyWall'), '/photos', String(photos.length))}
      ${photos.length === 0
        ? widgetEmpty(t('photos.emptyWallWidget'))
        : html`
            <div class="dash-photos-grid">
              ${photos.map(
                (p) => html`
                  <a class="dash-photos-thumb" href="#/photos" title="${p.caption || p.album_name || p.uploader_name}">
                    <img src="${safeUrl(p.thumb_url)}" alt="${p.caption || p.original_filename}" loading="lazy" />
                  </a>
                `,
              )}
            </div>
          `}
    </div>
  `;
}
