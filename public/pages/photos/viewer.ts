import { dateText } from '/utils/date-format.ts';
import { html, nothing } from 'lit-html';
import { t } from '/i18n.js';
import { draw } from '/utils/lit-draw.ts';
import { safeUrl } from '/utils/safe-url.ts';
import { showToast } from '/utils/toast-show.ts';
import { attachOverlay } from '/utils/overlay-history.ts';
import { inertOutside } from '/utils/background-inert.ts';
import { confirmModal } from '/components/modal/dialog.ts';
import {
  addComment,
  deleteComment,
  deletePhoto,
  formatBytes,
  getPhotoDetail,
  toggleFavorite,
  toggleReaction,
  updateAlbum,
  updatePhoto,
} from './api.ts';
import type { PhotoComment, PhotoItem } from './types.ts';

const QUICK_EMOJIS = ['❤️', '😂', '😮', '👏', '🔥', '😍'];

export interface LightboxOptions {
  items: PhotoItem[];
  startIndex: number;
  canManageAlbum: boolean;
  onChanged: () => void;
}

interface ViewerCallbacks {
  step: (delta: number) => void;
  close: () => void;
  onToggleFav: () => void;
  onToggleEmoji: (emoji: string) => void;
  onSaveCaption: (e: Event) => void;
  onSubmitComment: (e: Event) => void;
  onDeleteComment: (commentId: number) => void;
  onSetCover: () => void;
  onDeletePhoto: () => void;
  onTouchStart: (e: TouchEvent) => void;
  onTouchEnd: (e: TouchEvent) => void;
}

function renderCommentsSection(comments: PhotoComment[], loading: boolean, cb: ViewerCallbacks) {
  return html`
    <div class="photos-comments-list">
      <strong class="photos-comments__title">${t('photos.comments')} (${comments.length})</strong>
      ${loading
        ? html`<span class="photos-comments__hint">${t('common.loading')}</span>`
        : comments.length === 0
          ? html`<span class="photos-comments__hint">${t('photos.noComments')}</span>`
          : comments.map(
              (c) => html`
                <div class="photos-comment-item">
                  <div class="photos-comment-item__head">
                    <span><strong>${c.author_name}</strong> · ${dateText(c.created_at)}</span>
                    ${c.can_delete
                      ? html`<button type="button" class="photos-lightbox__btn photos-comment__delete" @click=${() => cb.onDeleteComment(c.id)}>✕</button>`
                      : nothing}
                  </div>
                  <div>${c.body}</div>
                </div>
              `,
            )}
    </div>
  `;
}

function renderViewerMarkup(
  item: PhotoItem,
  index: number,
  total: number,
  comments: PhotoComment[],
  loadingComments: boolean,
  canManageAlbum: boolean,
  cb: ViewerCallbacks,
) {
  const reactionByEmoji = new Map(item.reactions.map((r) => [r.emoji, r]));
  const dateLabel = item.created_at ? dateText(item.created_at) : '';

  return html`
    <div class="photos-lightbox" role="dialog" aria-modal="true" aria-label="${t('photos.viewerTitle')}">
      <div class="photos-lightbox__top">
        <div class="photos-lightbox__meta">
          <strong>${item.uploader_name}</strong>
          <span> · ${dateLabel} · ${formatBytes(item.size_bytes)}</span>
          <span> · ${index + 1} / ${total}</span>
        </div>
        <div class="photos-lightbox__actions">
          <button type="button" class="photos-lightbox__btn ${item.is_favorite ? 'photos-lightbox__btn--active' : ''}" @click=${cb.onToggleFav}>
            ${item.is_favorite ? '❤️' : '🤍'} ${item.favorite_count > 0 ? item.favorite_count : ''}
          </button>
          <a class="photos-lightbox__btn" href="${safeUrl(item.download_url)}" download>⬇ ${t('photos.download')}</a>
          ${canManageAlbum ? html`<button type="button" class="photos-lightbox__btn" @click=${cb.onSetCover}>${t('photos.setCover')}</button>` : nothing}
          ${item.can_delete ? html`<button type="button" class="photos-lightbox__btn photos-lightbox__btn--danger" @click=${cb.onDeletePhoto}>${t('common.delete')}</button>` : nothing}
          <button type="button" class="photos-lightbox__btn" @click=${cb.close} aria-label="${t('common.close')}">✕</button>
        </div>
      </div>

      <div class="photos-lightbox__body">
        <div class="photos-lightbox__stage" @touchstart=${cb.onTouchStart} @touchend=${cb.onTouchEnd}>
          ${total > 1 ? html`<button type="button" class="photos-lightbox__nav photos-lightbox__nav--prev" @click=${() => cb.step(-1)} aria-label="Previous">‹</button>` : nothing}
          ${item.media_type === 'video'
            ? html`<video class="photos-lightbox__media" src="${safeUrl(item.file_url)}" controls playsinline></video>`
            : html`<img class="photos-lightbox__media" src="${safeUrl(item.file_url)}" alt="${item.caption || item.original_filename}" />`}
          ${total > 1 ? html`<button type="button" class="photos-lightbox__nav photos-lightbox__nav--next" @click=${() => cb.step(1)} aria-label="Next">›</button>` : nothing}
        </div>

        <aside class="photos-lightbox__side">
          ${item.can_edit
            ? html`
                <form class="photos-caption-row" @submit=${cb.onSaveCaption}>
                  <input class="photos-caption-input" type="text" name="caption" maxlength="1000" .value=${item.caption || ''} placeholder="${t('photos.captionPlaceholder')}" />
                  <button type="submit" class="photos-lightbox__btn">${t('common.save')}</button>
                </form>
              `
            : item.caption ? html`<p class="photos-lightbox__caption">${item.caption}</p>` : nothing}

          <div class="photos-reactions-bar">
            ${QUICK_EMOJIS.map((emoji) => {
              const found = reactionByEmoji.get(emoji);
              return html`
                <button type="button" class="photos-reaction-pill ${found?.reacted_by_me ? 'photos-reaction-pill--active' : ''}" @click=${() => cb.onToggleEmoji(emoji)}>
                  ${emoji}${found ? ` ${found.count}` : ''}
                </button>
              `;
            })}
          </div>

          ${renderCommentsSection(comments, loadingComments, cb)}

          <form class="photos-comment-form" @submit=${cb.onSubmitComment}>
            <input class="photos-comment-input" type="text" name="comment" maxlength="2000" placeholder="${t('photos.commentPlaceholder')}" />
            <button type="submit" class="photos-lightbox__btn">${t('photos.postComment')}</button>
          </form>
        </aside>
      </div>
    </div>
  `;
}

export function openPhotoLightbox(opts: LightboxOptions): () => void {
  let items = [...opts.items];
  let index = Math.max(0, Math.min(opts.startIndex, items.length - 1));
  let comments: PhotoComment[] = [];
  let loadingComments = false;
  let touchStartX = 0;
  let touchStartY = 0;

  const host = document.createElement('div');
  host.className = 'photos-lightbox-host';
  document.body.appendChild(host);

  const current = (): PhotoItem | null => items[index] ?? null;
  let releaseBackground: (() => void) | null = null;
  const close = () => { document.removeEventListener('keydown', onKeyDown); releaseBackground?.(); releaseBackground = null; host.remove(); };

  async function loadDetail(photoId: number) {
    loadingComments = true;
    redraw();
    try {
      const res = await getPhotoDetail(photoId);
      const idx = items.findIndex((p) => p.id === photoId);
      if (idx !== -1) { items[idx] = { ...items[idx], ...res.data }; comments = res.data.comments ?? []; }
    } catch { comments = []; } finally { loadingComments = false; redraw(); }
  }

  function step(delta: number) {
    if (items.length <= 1) return;
    index = (index + delta + items.length) % items.length;
    comments = [];
    const item = current();
    redraw();
    if (item) void loadDetail(item.id);
  }

  function onKeyDown(e: KeyboardEvent) {
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') { if (e.key === 'Escape') close(); return; }
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowLeft') step(-1);
    else if (e.key === 'ArrowRight') step(1);
  }
  document.addEventListener('keydown', onKeyDown);

  const cb: ViewerCallbacks = {
    step,
    close,
    onTouchStart: (e) => { touchStartX = e.changedTouches[0]?.clientX ?? 0; touchStartY = e.changedTouches[0]?.clientY ?? 0; },
    onTouchEnd: (e) => {
      const dx = (e.changedTouches[0]?.clientX ?? 0) - touchStartX;
      const dy = (e.changedTouches[0]?.clientY ?? 0) - touchStartY;
      if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy)) step(dx < 0 ? 1 : -1);
    },
    onToggleFav: async () => {
      const item = current(); if (!item) return;
      try { const r = await toggleFavorite(item.id); item.is_favorite = r.data.favorited; item.favorite_count = r.data.favorite_count; redraw(); opts.onChanged(); }
      catch (err) { showToast(t('photos.errorAction'), 'danger'); }
    },
    onToggleEmoji: async (emoji) => {
      const item = current(); if (!item) return;
      try { const r = await toggleReaction(item.id, emoji); item.reactions = r.data.reactions; redraw(); opts.onChanged(); }
      catch (err) { showToast(t('photos.errorAction'), 'danger'); }
    },
    onSaveCaption: async (e) => {
      e.preventDefault(); const item = current(); if (!item) return;
      const input = (e.currentTarget as HTMLFormElement).querySelector('input[name="caption"]') as HTMLInputElement | null;
      const caption = input?.value.trim() ?? '';
      try { await updatePhoto(item.id, { caption }); item.caption = caption; showToast(t('photos.captionSaved'), 'success'); redraw(); opts.onChanged(); }
      catch (err) { showToast(t('photos.errorAction'), 'danger'); }
    },
    onSubmitComment: async (e) => {
      e.preventDefault(); const item = current(); if (!item) return;
      const input = (e.currentTarget as HTMLFormElement).querySelector('input[name="comment"]') as HTMLInputElement | null;
      const body = input?.value.trim() ?? ''; if (!body) return;
      try { const r = await addComment(item.id, body); comments = [...comments, r.data]; item.comment_count = comments.length; if (input) input.value = ''; redraw(); opts.onChanged(); }
      catch (err) { showToast(t('photos.errorAction'), 'danger'); }
    },
    onDeleteComment: async (commentId) => {
      const item = current(); if (!item) return;
      try { await deleteComment(item.id, commentId); comments = comments.filter((c) => c.id !== commentId); item.comment_count = comments.length; redraw(); opts.onChanged(); }
      catch (err) { showToast(t('photos.errorAction'), 'danger'); }
    },
    onSetCover: async () => {
      const item = current(); if (!item) return;
      try { await updateAlbum(item.album_id, { cover_photo_id: item.id }); showToast(t('photos.coverUpdated'), 'success'); opts.onChanged(); }
      catch (err) { showToast(t('photos.errorAction'), 'danger'); }
    },
    onDeletePhoto: async () => {
      const item = current(); if (!item) return;
      if (!await confirmModal(t('photos.confirmDeletePhoto'), { danger: true, confirmLabel: t('common.delete'), detail: t('photos.deletePhotoDetail') })) return;
      try {
        await deletePhoto(item.id);
        items = items.filter((p) => p.id !== item.id);
        opts.onChanged();
        if (items.length === 0) { close(); return; }
        if (index >= items.length) index = items.length - 1;
        const next = current(); redraw(); if (next) void loadDetail(next.id);
      } catch (err) { showToast(t('photos.errorAction'), 'danger'); }
    },
  };

  function redraw() {
    const item = current();
    if (!item) { close(); return; }
    draw(host, renderViewerMarkup(item, index, items.length, comments, loadingComments, opts.canManageAlbum, cb));
  }

  attachOverlay(host, close);
  releaseBackground = inertOutside(host);
  const first = current();
  redraw();
  if (first) void loadDetail(first.id);
  return close;
}
