/**
 * Page: Shared Family Photo Albums (/photos)
 */

import { html, nothing } from 'lit-html';
import { t } from '/i18n.js';
import { draw, foreign } from '/utils/lit-draw.ts';
import { REQUIRED_MARK } from '/utils/html.ts';
import { safeUrl } from '/utils/safe-url.ts';
import { lendPageStyle } from '/utils/component-style.ts';
import { showToast } from '/utils/toast-show.ts';
import { confirmModal } from '/components/modal/dialog.ts';
import {
  createAlbum,
  deleteAlbum,
  formatBytes,
  formatDuration,
  getStorageReport,
  listAlbumItems,
  listAlbums,
  updateAlbum,
  updateStorageLimit,
  uploadPhotoFile,
} from './api.ts';
import { openPhotoLightbox } from './viewer.ts';
import type { PhotoAlbum, PhotoItem, PhotoStorageReport, PhotosAlbumsMeta } from './types.ts';

type ActiveView =
  | { kind: 'albums' }
  | { kind: 'album'; albumId: number }
  | { kind: 'favorites' }
  | { kind: 'recent' };

interface PageState {
  albums: PhotoAlbum[];
  meta: PhotosAlbumsMeta | null;
  view: ActiveView;
  activeAlbum: PhotoAlbum | null;
  items: PhotoItem[];
  loading: boolean;
  uploading: { done: number; total: number; filename: string } | null;
  albumModal: { mode: 'create' | 'rename'; album?: PhotoAlbum } | null;
  storageModal: PhotoStorageReport | null;
}

interface PageHandlers {
  openView: (v: ActiveView) => void;
  openCreateModal: () => void;
  openRenameModal: (album: PhotoAlbum, e: Event) => void;
  closeAlbumModal: () => void;
  onSubmitAlbumModal: (e: Event) => void;
  onDeleteAlbum: (album: PhotoAlbum, e?: Event) => void;
  onFilesSelected: (e: Event) => void;
  openStorageUsage: () => void;
  closeStorageModal: () => void;
  onSaveStorageLimit: (e: Event) => void;
  openViewerAt: (idx: number) => void;
}

function renderAlbumGridView(state: PageState, h: PageHandlers) {
  const meta = state.meta;
  return html`
    <div class="photos-albums-grid">
      <button type="button" class="photos-album-card" @click=${() => h.openView({ kind: 'favorites' })}>
        <div class="photos-album-card__cover">
          ${meta?.favorites_cover_url
            ? html`<img src="${safeUrl(meta.favorites_cover_url)}" alt="${t('photos.favorites')}" loading="lazy" />`
            : html`<span class="photos-album-card__placeholder">❤️</span>`}
          <span class="photos-album-card__badge photos-album-card__badge--fav">❤️ ${t('photos.favorites')}</span>
        </div>
        <div class="photos-album-card__body">
          <div>
            <div class="photos-album-card__name">${t('photos.favorites')}</div>
            <div class="photos-album-card__meta">${meta?.favorites_count ?? 0} ${t('photos.items')}</div>
          </div>
        </div>
      </button>

      <button type="button" class="photos-album-card" @click=${() => h.openView({ kind: 'recent' })}>
        <div class="photos-album-card__cover">
          ${state.albums[0]?.cover_url
            ? html`<img src="${safeUrl(state.albums[0].cover_url)}" alt="${t('photos.recent')}" loading="lazy" />`
            : html`<span class="photos-album-card__placeholder">🖼️</span>`}
          <span class="photos-album-card__badge">${t('photos.familyWall')}</span>
        </div>
        <div class="photos-album-card__body">
          <div>
            <div class="photos-album-card__name">${t('photos.recent')}</div>
            <div class="photos-album-card__meta">${meta?.total_items ?? 0} ${t('photos.items')}</div>
          </div>
        </div>
      </button>

      ${state.albums.map(
        (album) => html`
          <div class="photos-album-card" role="button" tabindex="0" @click=${() => h.openView({ kind: 'album', albumId: album.id })} @keydown=${(e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') h.openView({ kind: 'album', albumId: album.id }); }}>
            <div class="photos-album-card__cover">
              ${album.cover_url
                ? html`<img src="${safeUrl(album.cover_url)}" alt="${album.name}" loading="lazy" />`
                : html`<span class="photos-album-card__placeholder">📷</span>`}
            </div>
            <div class="photos-album-card__body">
              <div>
                <div class="photos-album-card__name">${album.name}</div>
                <div class="photos-album-card__meta">${album.item_count} ${t('photos.items')}</div>
              </div>
              ${album.can_manage
                ? html`
                    <div class="photos-album-card__actions">
                      <button type="button" class="btn btn-sm btn-ghost" title="${t('photos.renameAlbum')}" @click=${(e: Event) => h.openRenameModal(album, e)}>✎</button>
                      <button type="button" class="btn btn-sm btn-ghost" title="${t('common.delete')}" @click=${(e: Event) => h.onDeleteAlbum(album, e)}>🗑</button>
                    </div>
                  `
                : nothing}
            </div>
          </div>
        `,
      )}
    </div>

    ${state.albums.length === 0
      ? html`
          <div class="photos-empty">
            <p class="photos-empty__title">${t('photos.emptyAlbumsTitle')}</p>
            <p>${t('photos.emptyAlbumsBody')}</p>
            <button type="button" class="btn btn-primary" @click=${h.openCreateModal}>+ ${t('photos.newAlbum')}</button>
          </div>
        `
      : nothing}
  `;
}

function renderMediaGridView(state: PageState, h: PageHandlers) {
  if (state.items.length === 0) {
    return html`
      <div class="photos-empty">
        <p class="photos-empty__title">${t('photos.emptyItemsTitle')}</p>
        <p>${state.view.kind === 'favorites' ? t('photos.emptyFavoritesBody') : t('photos.emptyItemsBody')}</p>
      </div>
    `;
  }
  return html`
    <div class="photos-media-grid">
      ${state.items.map((item, idx) => {
        const reactionCount = item.reactions.reduce((acc, r) => acc + r.count, 0);
        return html`
          <div class="photos-tile" role="button" tabindex="0" @click=${() => h.openViewerAt(idx)} @keydown=${(e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') h.openViewerAt(idx); }}>
            <img src="${safeUrl(item.thumb_url)}" alt="${item.caption || item.original_filename}" loading="lazy" />
            ${item.is_favorite ? html`<span class="photos-tile__fav" aria-label="Favorite">❤️</span>` : nothing}
            ${item.media_type === 'video' ? html`<span class="photos-tile__video-badge">▶ ${formatDuration(item.duration_sec) || 'Video'}</span>` : nothing}
            <div class="photos-tile__footer">
              <span class="photos-tile__caption">${item.caption || item.uploader_name}</span>
              <span class="photos-tile__counts">
                ${reactionCount > 0 ? html`<span>☺ ${reactionCount}</span>` : nothing}
                ${item.comment_count > 0 ? html`<span>💬 ${item.comment_count}</span>` : nothing}
              </span>
            </div>
          </div>
        `;
      })}
    </div>
  `;
}

function renderModalsView(state: PageState, h: PageHandlers) {
  if (state.albumModal) {
    const m = state.albumModal;
    return html`
      <div class="photos-modal-backdrop" @click=${(e: Event) => { if (e.target === e.currentTarget) h.closeAlbumModal(); }}>
        <form class="photos-modal" novalidate @submit=${h.onSubmitAlbumModal}>
          <h2 class="photos-modal__title">${m.mode === 'create' ? t('photos.newAlbum') : t('photos.renameAlbum')}</h2>
          <div class="photos-modal__field">
            <label for="photos-album-name">${t('photos.albumName')}${foreign(REQUIRED_MARK)}</label>
            <input id="photos-album-name" name="name" type="text" required maxlength="120" .value=${m.album?.name || ''} />
          </div>
          <div class="photos-modal__field">
            <label for="photos-album-desc">${t('photos.albumDescription')}</label>
            <textarea id="photos-album-desc" name="description" rows="2" maxlength="500" .value=${m.album?.description || ''}></textarea>
          </div>
          <div class="photos-modal__actions">
            <button type="button" class="btn btn-ghost" @click=${h.closeAlbumModal}>${t('common.cancel')}</button>
            <button type="submit" class="btn btn-primary">${t('common.save')}</button>
          </div>
        </form>
      </div>
    `;
  }
  if (state.storageModal) {
    const s = state.storageModal;
    return html`
      <div class="photos-modal-backdrop" @click=${(e: Event) => { if (e.target === e.currentTarget) h.closeStorageModal(); }}>
        <div class="photos-modal">
          <h2 class="photos-modal__title">${t('photos.storageTitle')}</h2>
          <div>
            <div class="photos-storage-summary">
              <span>${formatBytes(s.used_bytes)} / ${formatBytes(s.limit_bytes)}</span>
              <strong>${s.percent_used}%</strong>
            </div>
            <div class="photos-upload-bar__track"><div class="photos-upload-bar__fill" style="width:${Math.min(100, s.percent_used)}%;"></div></div>
          </div>
          <table class="photos-storage-table">
            <thead><tr><th>${t('photos.member')}</th><th>${t('photos.photosCol')}</th><th>${t('photos.videosCol')}</th><th>${t('photos.usedCol')}</th></tr></thead>
            <tbody>${s.members.map((m) => html`<tr><td>${m.display_name}</td><td>${m.photo_count}</td><td>${m.video_count}</td><td>${formatBytes(m.total_bytes)}</td></tr>`)}</tbody>
          </table>
          ${!s.env_locked
            ? html`
                <form class="photos-modal__field" novalidate @submit=${h.onSaveStorageLimit}>
                  <label for="photos-limit-mb">${t('photos.storageLimitMb')}</label>
                  <div class="photos-storage-limit-row">
                    <input id="photos-limit-mb" name="limit_mb" type="number" min="50" max="1048576" .value=${String(s.limit_mb)}  />
                    <button type="submit" class="btn btn-primary">${t('common.save')}</button>
                  </div>
                </form>
              `
            : html`<p class="photos-subtitle">${t('photos.storageEnvLocked')}</p>`}
          <div class="photos-modal__actions"><button type="button" class="btn btn-ghost" @click=${h.closeStorageModal}>${t('common.close')}</button></div>
        </div>
      </div>
    `;
  }
  return nothing;
}

function renderPageMarkup(state: PageState, h: PageHandlers) {
  const viewTitle = state.view.kind === 'albums'
    ? t('photos.title')
    : state.view.kind === 'favorites'
      ? t('photos.favorites')
      : state.view.kind === 'recent'
        ? t('photos.recent')
        : state.activeAlbum?.name || t('photos.title');

  return html`
    <div class="photos-page app-page app-page--full" data-composition="full">
      <div class="page-toolbar page-toolbar--title-tools">
        <div class="photos-breadcrumb">
          ${state.view.kind !== 'albums' ? html`<button type="button" class="btn btn-ghost btn-sm" @click=${() => h.openView({ kind: 'albums' })}>← ${t('photos.allAlbums')}</button>` : nothing}
          <div>
            <h1 class="page-toolbar__title photos-breadcrumb__title">${viewTitle}</h1>
            ${state.view.kind === 'album' && state.activeAlbum?.description ? html`<p class="photos-subtitle">${state.activeAlbum.description}</p>` : nothing}
          </div>
        </div>
        <div class="page-toolbar__actions photos-toolbar-group">
          ${state.view.kind === 'albums'
            ? html`
                ${state.meta?.is_admin ? html`<button type="button" class="btn btn-ghost" @click=${h.openStorageUsage}>${t('photos.storageButton')}</button>` : nothing}
                <button type="button" class="btn btn-primary" @click=${h.openCreateModal}>+ ${t('photos.newAlbum')}</button>
              `
            : state.view.kind === 'album'
              ? html`
                  <label class="btn btn-primary photos-upload-label">
                    + ${t('photos.uploadMedia')}
                    <input type="file" accept="image/*,video/*" multiple class="photos-file-input" @change=${h.onFilesSelected} />
                  </label>
                `
              : nothing}
        </div>
      </div>
      ${state.uploading
        ? html`
            <div class="photos-upload-bar">
              <div class="photos-upload-status">${t('photos.uploading')} ${state.uploading.done + 1} / ${state.uploading.total}: ${state.uploading.filename}</div>
              <div class="photos-upload-bar__track"><div class="photos-upload-bar__fill" style="width:${Math.round(((state.uploading.done + 0.5) / state.uploading.total) * 100)}%;"></div></div>
            </div>
          `
        : nothing}
      ${state.loading ? html`<p class="photos-subtitle">${t('common.loading')}</p>` : state.view.kind === 'albums' ? renderAlbumGridView(state, h) : renderMediaGridView(state, h)}
      ${renderModalsView(state, h)}
    </div>
  `;
}

export async function render(container: HTMLElement, { signal }: { user: unknown; signal?: AbortSignal }) {
  if (signal?.aborted) return;
  lendPageStyle('/styles/photos.css', signal);

  const state: PageState = {
    albums: [], meta: null, view: { kind: 'albums' }, activeAlbum: null,
    items: [], loading: true, uploading: null, albumModal: null, storageModal: null,
  };
  let closeLightbox: (() => void) | null = null;
  signal?.addEventListener('abort', () => { closeLightbox?.(); });

  async function refreshAlbums() {
    const res = await listAlbums();
    if (!signal?.aborted) { state.albums = res.data || []; state.meta = res.meta || null; }
  }

  async function openView(next: ActiveView) {
    state.view = next; state.loading = true; redraw();
    try {
      if (next.kind === 'albums') { state.activeAlbum = null; state.items = []; await refreshAlbums(); }
      else if (next.kind === 'favorites') { state.activeAlbum = null; state.items = (await listAlbumItems('favorites')).data || []; }
      else if (next.kind === 'recent') { state.activeAlbum = null; state.items = (await listAlbumItems('recent')).data || []; }
      else {
        const res = await listAlbumItems(next.albumId);
        state.items = res.data || [];
        state.activeAlbum = res.meta?.album ?? state.albums.find((a) => a.id === next.albumId) ?? null;
      }
    } catch (err) { showToast(t('photos.errorLoad'), 'danger'); }
    finally { if (!signal?.aborted) { state.loading = false; redraw(); } }
  }

  const handlers: PageHandlers = {
    openView: (v) => { void openView(v); },
    openCreateModal: () => { state.albumModal = { mode: 'create' }; redraw(); },
    openRenameModal: (album, e) => { e.stopPropagation(); state.albumModal = { mode: 'rename', album }; redraw(); },
    closeAlbumModal: () => { state.albumModal = null; redraw(); },
    closeStorageModal: () => { state.storageModal = null; redraw(); },
    openViewerAt: (idx) => {
      closeLightbox?.();
      closeLightbox = openPhotoLightbox({
        items: state.items, startIndex: idx,
        canManageAlbum: Boolean(state.activeAlbum?.can_manage),
        onChanged: () => { void openView(state.view); },
      });
    },
    onFilesSelected: async (e) => {
      const input = e.currentTarget as HTMLInputElement;
      const files = Array.from(input.files || []);
      input.value = '';
      if (files.length === 0 || state.view.kind !== 'album') return;
      const albumId = state.view.albumId;
      let uploaded = 0;
      for (const file of files) {
        if (signal?.aborted) break;
        state.uploading = { done: uploaded, total: files.length, filename: file.name }; redraw();
        try { await uploadPhotoFile(albumId, file); uploaded += 1; }
        catch (err) { showToast(`${file.name}: ${t('photos.errorUpload')}`, 'danger'); }
      }
      state.uploading = null;
      if (uploaded > 0) showToast(t('photos.uploadedCount', { count: uploaded }), 'success');
      await refreshAlbums();
      await openView({ kind: 'album', albumId });
    },
    onSubmitAlbumModal: async (e) => {
      e.preventDefault(); const modal = state.albumModal; if (!modal) return;
      const form = e.currentTarget as HTMLFormElement;
      const name = ((form.querySelector('input[name="name"]') as HTMLInputElement | null)?.value || '').trim();
      const description = ((form.querySelector('textarea[name="description"]') as HTMLTextAreaElement | null)?.value || '').trim();
      if (!name) return;
      try {
        if (modal.mode === 'create') {
          const res = await createAlbum(name, description); state.albumModal = null;
          await refreshAlbums(); await openView({ kind: 'album', albumId: res.data.id });
        } else if (modal.album) {
          await updateAlbum(modal.album.id, { name, description }); state.albumModal = null;
          await refreshAlbums();
          if (state.view.kind === 'album' && state.view.albumId === modal.album.id) await openView({ kind: 'album', albumId: modal.album.id });
          else redraw();
        }
      } catch (err) { showToast(t('photos.errorAction'), 'danger'); }
    },
    onDeleteAlbum: async (album, e) => {
      e?.stopPropagation();
      if (!await confirmModal(t('photos.confirmDeleteAlbum', { name: album.name }), { danger: true, confirmLabel: t('common.delete'), detail: t('photos.deleteAlbumDetail') })) return;
      try { await deleteAlbum(album.id); showToast(t('photos.albumDeleted'), 'success'); await openView({ kind: 'albums' }); }
      catch (err) { showToast(t('photos.errorAction'), 'danger'); }
    },
    openStorageUsage: async () => {
      try { state.storageModal = (await getStorageReport()).data; redraw(); }
      catch (err) { showToast(t('photos.errorAction'), 'danger'); }
    },
    onSaveStorageLimit: async (e) => {
      e.preventDefault();
      const raw = Number(((e.currentTarget as HTMLFormElement).querySelector('input[name="limit_mb"]') as HTMLInputElement | null)?.value);
      if (!Number.isFinite(raw) || raw < 50) return;
      try {
        await updateStorageLimit(raw); showToast(t('photos.storageLimitSaved'), 'success');
        state.storageModal = (await getStorageReport()).data; await refreshAlbums(); redraw();
      } catch (err) { showToast(t('photos.errorAction'), 'danger'); }
    },
  };

  function redraw() { draw(container, renderPageMarkup(state, handlers)); }
  await openView({ kind: 'albums' });
}
