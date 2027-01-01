/**
 * Page: Family Chat
 * Purpose: FamilyWall-style household messaging: shared Family group room,
 *          1:1 direct messages, small-group chats, emoji picker, photo
 *          attachments, replies/quotes, reactions, read receipts, unread
 *          badges, edit/delete, and SSE live updates with polling fallback.
 * Dependencies: /api.js, /i18n.js, /permissions.ts, /utils/nav-badges.ts,
 *               /utils/toast-show.ts, /utils/tactile.ts, /shared/timezone.ts, ./modals.ts
 */
import { api } from '/api.js';
import { t, formatTime as formatClockTime } from '/i18n.js';
import { dateText } from '/utils/date-format.ts';
import { isNavModuleReadOnly } from '/permissions.ts';
import { setNavBadge } from '/utils/nav-badges.ts';
import { showToast } from '/utils/toast-show.ts';
import { reloadAfterSave } from '/utils/reload-after-save.ts';
import { isImeComposing } from '/utils/tactile.ts';
import { todayKey, zonedDateKey, zonedTimeKey } from '/shared/timezone.ts';
import {
  createAvatar,
  el,
  openGroupEditModal,
  openLightbox,
  openNewChatModal,
  type ChatModalMember,
} from './modals.ts';

type ChatUser = { id: number; username?: string; display_name?: string; role?: string; family_role?: string };

type ChatParticipant = {
  user_id: number;
  role: string;
  username: string;
  display_name: string;
  avatar_color: string;
  avatar_url: string | null;
  family_role: string;
  user_role: string;
  last_read_message_id: number | null;
  last_read_at: string | null;
};

type ChatConversation = {
  id: number;
  kind: 'family' | 'direct' | 'group';
  title: string | null;
  created_by: number | null;
  created_at: string;
  last_message_at: string | null;
  my_role: string;
  my_last_read_message_id: number | null;
  unread_count: number;
  participants: ChatParticipant[];
  last_message: {
    id: number;
    sender_id: number | null;
    sender_name: string | null;
    body: string;
    deleted_at: string | null;
    created_at: string;
    has_attachment: boolean;
  } | null;
};

type ChatAttachment = { id: number; file_name: string; mime_type: string; size_bytes: number; url: string };
type ChatReaction = { emoji: string; count: number; reacted_by_me: boolean; user_names: string[] };

type ChatMessage = {
  id: number;
  conversation_id: number;
  sender_id: number | null;
  sender_name: string | null;
  sender_avatar_color: string;
  sender_avatar_url: string | null;
  body: string;
  reply_to_message_id: number | null;
  reply_to: {
    id: number;
    sender_id: number | null;
    sender_name: string | null;
    body: string;
    deleted_at: string | null;
    has_attachment: boolean;
  } | null;
  attachments: ChatAttachment[];
  reactions: ChatReaction[];
  edited_at: string | null;
  deleted_at: string | null;
  deleted_by: number | null;
  created_at: string;
  can_edit: boolean;
  can_delete: boolean;
};

type PendingPhoto = { file_name: string; data_url: string };
type EmojiMode = null | { kind: 'composer' } | { kind: 'react'; messageId: number };

const QUICK_EMOJIS = [
  '❤️', '😂', '👍', '🎉', '😮', '😢', '🙏', '🔥',
  '😊', '😍', '🥰', '😎', '🤔', '😅', '🙌', '👏',
  '🏠', '🚗', '🍽️', '🍕', '🎂', '⚽', '💃', '🥋',
  '📅', '✅', '⭐', '🌟', '💯', '🎁', '🐶', '☀️',
];
const QUICK_REACTIONS = ['❤️', '👍', '😂', '😮', '😢', '🎉'];
const MAX_IMAGE_BYTES = 5_242_880;
const MAX_ATTACHMENTS = 4;
const POLL_FALLBACK_MS = 8_000;

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const hhmm = zonedTimeKey(iso);
  return hhmm ? formatClockTime(hhmm) : '';
}

function formatDayLabel(iso: string): string {
  const key = zonedDateKey(iso);
  if (!key) return '';
  return key === todayKey() ? (t('common.today') || 'Today') : dateText(key);
}

function convDisplayTitle(conv: ChatConversation): string {
  return conv.kind === 'family' ? (t('chat.familyRoom') || 'Family') : (conv.title || t('chat.title'));
}

function updateUnreadNavBadge(conversations: ChatConversation[]): void {
  const total = conversations.reduce((sum, c) => sum + (Number(c.unread_count) || 0), 0);
  setNavBadge('/chat', total, (count) => (count > 0 ? t('chat.navLabelUnread', { count }) : t('nav.chat')), 'accent');
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

function computeReadReceiptsByMessage(conv: ChatConversation, messages: ChatMessage[], meId: number): Map<number, string[]> {
  const map = new Map<number, string[]>();
  if (messages.length === 0) return map;
  const msgIdSet = new Set(messages.map((m) => m.id));
  for (const p of conv.participants) {
    if (p.user_id === meId || p.last_read_message_id == null) continue;
    let targetId: number | null = msgIdSet.has(p.last_read_message_id) ? p.last_read_message_id : null;
    if (targetId == null) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i].id <= p.last_read_message_id) {
          targetId = messages[i].id;
          break;
        }
      }
    }
    if (targetId != null) {
      const names = map.get(targetId) ?? [];
      names.push(p.display_name);
      map.set(targetId, names);
    }
  }
  return map;
}

type ChatState = {
  meId: number;
  meIsAdmin: boolean;
  readOnly: boolean;
  conversations: ChatConversation[];
  members: ChatModalMember[];
  activeConvId: number | null;
  messages: ChatMessage[];
  hasMoreOlder: boolean;
  replyTo: ChatMessage | null;
  editingMessageId: number | null;
  pendingPhotos: PendingPhoto[];
  emojiPopoverMode: EmojiMode;
  mobilePane: 'list' | 'thread';
  sending: boolean;
  draftText: string;
};

type ChatDom = {
  page: HTMLElement;
  shell: HTMLElement;
  convListEl: HTMLElement;
  threadAvatarSlot: HTMLElement;
  threadTitleEl: HTMLElement;
  threadSubtitleEl: HTMLElement;
  threadActionsSlot: HTMLElement;
  messagesEl: HTMLElement;
  composerAreaEl: HTMLElement;
};

type ChatActions = {
  selectConversation: (id: number, opts?: { openMobileThread?: boolean }) => Promise<void>;
  refreshConversations: (opts?: { silent?: boolean }) => Promise<void>;
  loadOlderMessages: () => Promise<void>;
  handleSend: () => Promise<void>;
  submitEdit: (messageId: number, body: string) => Promise<void>;
  handleDeleteMessage: (messageId: number) => Promise<void>;
  handleToggleReaction: (messageId: number, emoji: string) => Promise<void>;
  handleFilePick: (files: FileList | null) => Promise<void>;
  redrawMessages: (opts?: { scrollToBottom?: boolean }) => void;
  redrawComposer: () => void;
};

function renderConversationListView(s: ChatState, dom: ChatDom, actions: ChatActions): void {
  dom.convListEl.replaceChildren();
  if (s.conversations.length === 0) {
    dom.convListEl.append(el('div', 'chat-empty', t('chat.noConversations')));
    return;
  }
  for (const conv of s.conversations) {
    const btn = el('button', conv.id === s.activeConvId ? 'chat-conv-item chat-conv-item--active' : 'chat-conv-item');
    btn.type = 'button';
    btn.dataset.conversationId = String(conv.id);
    const peer = conv.kind === 'direct' ? conv.participants.find((p) => p.user_id !== s.meId) ?? conv.participants[0] : null;
    const title = convDisplayTitle(conv);
    const avatar = conv.kind === 'family'
      ? createAvatar('🏠', 'var(--module-chat, var(--color-accent))', null)
      : peer
        ? createAvatar(peer.display_name, peer.avatar_color, peer.avatar_url)
        : createAvatar(title, 'var(--module-chat, var(--color-accent))', null);

    const body = el('div', 'chat-conv-item__body');
    const top = el('div', 'chat-conv-item__top');
    top.append(
      el('span', 'chat-conv-item__name', title),
      el('span', 'chat-conv-item__time', formatTime(conv.last_message?.created_at || conv.last_message_at)),
    );

    const bottom = el('div', 'chat-conv-item__bottom');
    let previewText = '';
    if (conv.last_message) {
      if (conv.last_message.deleted_at) {
        previewText = t('chat.deleted');
      } else {
        const prefix = conv.last_message.sender_id === s.meId
          ? `${t('chat.you')}: `
          : conv.kind !== 'direct' && conv.last_message.sender_name ? `${conv.last_message.sender_name}: ` : '';
        const text = conv.last_message.body || (conv.last_message.has_attachment ? `📷 ${t('chat.photo')}` : '');
        previewText = `${prefix}${text}`;
      }
    }
    bottom.append(el('span', 'chat-conv-item__preview', previewText));
    if (conv.unread_count > 0) {
      bottom.append(el('span', 'chat-unread-pill', conv.unread_count > 99 ? '99+' : String(conv.unread_count)));
    }
    body.append(top, bottom);
    btn.append(avatar, body);
    btn.addEventListener('click', () => void actions.selectConversation(conv.id, { openMobileThread: true }));
    dom.convListEl.append(btn);
  }
}

function renderThreadHeaderView(s: ChatState, dom: ChatDom, actions: ChatActions): void {
  const conv = s.conversations.find((c) => c.id === s.activeConvId) ?? null;
  dom.threadAvatarSlot.replaceChildren();
  dom.threadActionsSlot.replaceChildren();
  if (!conv) {
    dom.threadTitleEl.textContent = t('chat.title');
    dom.threadSubtitleEl.textContent = '';
    return;
  }
  const title = convDisplayTitle(conv);
  dom.threadTitleEl.textContent = title;
  const peer = conv.kind === 'direct' ? conv.participants.find((p) => p.user_id !== s.meId) ?? conv.participants[0] : null;
  if (conv.kind === 'family') {
    dom.threadAvatarSlot.append(createAvatar('🏠', 'var(--module-chat, var(--color-accent))', null));
    dom.threadSubtitleEl.textContent = conv.participants.map((p) => p.display_name).join(', ');
  } else if (peer) {
    dom.threadAvatarSlot.append(createAvatar(peer.display_name, peer.avatar_color, peer.avatar_url));
    dom.threadSubtitleEl.textContent = `@${peer.username}`;
  } else {
    dom.threadAvatarSlot.append(createAvatar(title, 'var(--module-chat, var(--color-accent))', null));
    dom.threadSubtitleEl.textContent = conv.participants.map((p) => p.display_name).join(', ');
  }
  if (!s.readOnly && conv.kind === 'group' && (conv.my_role === 'owner' || s.meIsAdmin)) {
    const editBtn = el('button', 'btn btn--sm btn--ghost', t('chat.editGroup'));
    editBtn.type = 'button';
    editBtn.addEventListener('click', () => openGroupEditModal(conv, s.members, s.meId, () => actions.refreshConversations({ silent: true })));
    dom.threadActionsSlot.append(editBtn);
  }
}

function buildMessageRow(
  msg: ChatMessage,
  conv: ChatConversation,
  seenNames: string[] | undefined,
  s: ChatState,
  dom: ChatDom,
  actions: ChatActions,
): HTMLElement {
  const mine = msg.sender_id === s.meId;
  const row = el('div', mine ? 'chat-msg-row chat-msg-row--mine' : 'chat-msg-row chat-msg-row--theirs');
  row.dataset.messageId = String(msg.id);
  if (!mine) row.append(createAvatar(msg.sender_name, msg.sender_avatar_color, msg.sender_avatar_url, true));

  const col = el('div', 'chat-msg-col');
  if (!mine && conv.kind !== 'direct') col.append(el('div', 'chat-msg-sender', msg.sender_name || '?'));

  const bubble = el('div', msg.deleted_at ? 'chat-bubble chat-bubble--deleted' : 'chat-bubble');
  if (msg.reply_to && !msg.deleted_at) {
    const quote = el('button', 'chat-reply-quote');
    quote.type = 'button';
    quote.append(
      el('span', 'chat-reply-quote__author', msg.reply_to.sender_name || '?'),
      el('span', 'chat-reply-quote__text', msg.reply_to.deleted_at ? t('chat.deleted') : msg.reply_to.body || (msg.reply_to.has_attachment ? `📷 ${t('chat.photo')}` : '')),
    );
    quote.addEventListener('click', () => {
      dom.messagesEl.querySelector(`[data-message-id="${msg.reply_to?.id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    bubble.append(quote);
  }

  if (msg.deleted_at) {
    bubble.append(el('div', 'chat-bubble__text', t('chat.deleted')));
  } else if (s.editingMessageId === msg.id) {
    const form = el('form', 'chat-edit-form');
    const input = document.createElement('input');
    input.type = 'text';
    input.value = msg.body;
    input.maxLength = 4000;
    const saveBtn = el('button', 'btn btn--sm btn--primary', t('chat.saveChanges'));
    saveBtn.type = 'submit';
    const cancelBtn = el('button', 'btn btn--sm btn--ghost', t('common.cancel'));
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => {
      s.editingMessageId = null;
      actions.redrawMessages();
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      void actions.submitEdit(msg.id, input.value);
    });
    form.append(input, saveBtn, cancelBtn);
    bubble.append(form);
  } else {
    if (msg.body) bubble.append(el('div', 'chat-bubble__text', msg.body));
    if (msg.attachments.length > 0) {
      const attWrap = el('div', 'chat-attachments');
      for (const att of msg.attachments) {
        const btn = el('button', 'chat-attachment-btn');
        btn.type = 'button';
        btn.title = att.file_name;
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.src = att.url;
        img.alt = att.file_name;
        img.loading = 'lazy';
        btn.append(img);
        btn.addEventListener('click', () => openLightbox(att.url, att.file_name));
        attWrap.append(btn);
      }
      bubble.append(attWrap);
    }
  }
  col.append(bubble);

  if (!msg.deleted_at && msg.reactions.length > 0) {
    const reactRow = el('div', 'chat-reactions');
    for (const r of msg.reactions) {
      const pill = el('button', r.reacted_by_me ? 'chat-reaction-pill chat-reaction-pill--mine' : 'chat-reaction-pill', `${r.emoji} ${r.count}`);
      pill.type = 'button';
      pill.title = r.user_names.join(', ');
      if (!s.readOnly) pill.addEventListener('click', () => void actions.handleToggleReaction(msg.id, r.emoji));
      reactRow.append(pill);
    }
    col.append(reactRow);
  }

  const meta = el('div', 'chat-msg-meta');
  meta.append(el('span', undefined, formatTime(msg.created_at)));
  if (msg.edited_at && !msg.deleted_at) meta.append(el('span', undefined, `· ${t('chat.edited')}`));
  if (!s.readOnly && !msg.deleted_at) {
    const actSpan = el('span', 'chat-msg-actions');
    const replyBtn = el('button', 'chat-icon-btn', t('chat.reply'));
    replyBtn.type = 'button';
    replyBtn.addEventListener('click', () => {
      s.replyTo = msg;
      actions.redrawComposer();
    });
    const reactBtn = el('button', 'chat-icon-btn', '😊+');
    reactBtn.type = 'button';
    reactBtn.title = t('chat.react');
    reactBtn.addEventListener('click', () => {
      s.emojiPopoverMode = s.emojiPopoverMode?.kind === 'react' && s.emojiPopoverMode.messageId === msg.id ? null : { kind: 'react', messageId: msg.id };
      actions.redrawComposer();
    });
    actSpan.append(replyBtn, reactBtn);
    if (msg.can_edit) {
      const editBtn = el('button', 'chat-icon-btn', t('chat.edit'));
      editBtn.type = 'button';
      editBtn.addEventListener('click', () => {
        s.editingMessageId = msg.id;
        actions.redrawMessages();
      });
      actSpan.append(editBtn);
    }
    if (msg.can_delete) {
      const delBtn = el('button', 'chat-icon-btn chat-icon-btn--danger', t('chat.delete'));
      delBtn.type = 'button';
      delBtn.addEventListener('click', () => void actions.handleDeleteMessage(msg.id));
      actSpan.append(delBtn);
    }
    meta.append(actSpan);
  }
  col.append(meta);
  if (seenNames && seenNames.length > 0) col.append(el('div', 'chat-read-receipt', t('chat.seenBy', { names: seenNames.join(', ') })));
  row.append(col);
  return row;
}

function renderMessagesView(s: ChatState, dom: ChatDom, actions: ChatActions, opts: { scrollToBottom?: boolean } = {}): void {
  const prevBottom = dom.messagesEl.scrollHeight - dom.messagesEl.scrollTop - dom.messagesEl.clientHeight;
  const conv = s.conversations.find((c) => c.id === s.activeConvId) ?? null;
  dom.messagesEl.replaceChildren();
  if (!conv) {
    dom.messagesEl.append(el('div', 'chat-empty', t('chat.noConversations')));
    return;
  }
  if (s.hasMoreOlder) {
    const olderBtn = el('button', 'btn btn--sm btn--ghost chat-load-older', t('chat.loadOlder'));
    olderBtn.type = 'button';
    olderBtn.addEventListener('click', () => void actions.loadOlderMessages());
    dom.messagesEl.append(olderBtn);
  }
  if (s.messages.length === 0) {
    dom.messagesEl.append(el('div', 'chat-empty', t('chat.noMessages')));
    return;
  }
  const receipts = computeReadReceiptsByMessage(conv, s.messages, s.meId);
  let lastDay = '';
  for (const msg of s.messages) {
    const dayKey = zonedDateKey(msg.created_at);
    if (dayKey && dayKey !== lastDay) {
      lastDay = dayKey;
      dom.messagesEl.append(el('div', 'chat-date-divider', formatDayLabel(msg.created_at)));
    }
    dom.messagesEl.append(buildMessageRow(msg, conv, receipts.get(msg.id), s, dom, actions));
  }
  if (opts.scrollToBottom || prevBottom < 80) {
    dom.messagesEl.scrollTop = dom.messagesEl.scrollHeight;
  }
}

function renderComposerView(s: ChatState, dom: ChatDom, actions: ChatActions): void {
  dom.composerAreaEl.replaceChildren();
  if (!s.activeConvId) return;
  if (s.readOnly) {
    dom.composerAreaEl.append(el('div', 'chat-readonly-bar', t('chat.readOnlyHint')));
    return;
  }
  const wrap = el('div', 'chat-composer-wrap');
  if (s.emojiPopoverMode) {
    const pop = el('div', 'chat-emoji-popover');
    const mode = s.emojiPopoverMode;
    for (const emoji of mode.kind === 'react' ? QUICK_REACTIONS : QUICK_EMOJIS) {
      const eb = el('button', 'chat-emoji-btn', emoji);
      eb.type = 'button';
      eb.addEventListener('click', () => {
        s.emojiPopoverMode = null;
        if (mode.kind === 'react') {
          actions.redrawComposer();
          void actions.handleToggleReaction(mode.messageId, emoji);
        } else {
          s.draftText += emoji;
          actions.redrawComposer();
        }
      });
      pop.append(eb);
    }
    wrap.append(pop);
  }
  if (s.replyTo) {
    const bar = el('div', 'chat-reply-bar');
    const cancelReply = el('button', 'chat-icon-btn', '✕');
    cancelReply.type = 'button';
    cancelReply.setAttribute('aria-label', t('common.cancel'));
    cancelReply.addEventListener('click', () => {
      s.replyTo = null;
      actions.redrawComposer();
    });
    bar.append(el('span', undefined, t('chat.replyingTo', { name: s.replyTo.sender_name || '?' })), cancelReply);
    wrap.append(bar);
  }
  if (s.pendingPhotos.length > 0) {
    const strip = el('div', 'chat-pending-photos');
    s.pendingPhotos.forEach((photo, idx) => {
      const item = el('div', 'chat-pending-photo');
      const img = document.createElement('img');
      img.src = photo.data_url;
      img.alt = photo.file_name;
      const rm = el('button', 'chat-pending-photo__rm', '✕');
      rm.type = 'button';
      rm.addEventListener('click', () => {
        s.pendingPhotos = s.pendingPhotos.filter((_, i) => i !== idx);
        actions.redrawComposer();
      });
      item.append(img, rm);
      strip.append(item);
    });
    wrap.append(strip);
  }
  const form = el('form', 'chat-composer');
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = 'image/jpeg,image/png,image/webp,image/gif';
  fileInput.multiple = true;
  fileInput.hidden = true;
  fileInput.addEventListener('change', () => {
    void actions.handleFilePick(fileInput.files);
    fileInput.value = '';
  });
  const photoBtn = el('button', 'btn btn--sm btn--ghost', '📷');
  photoBtn.type = 'button';
  photoBtn.title = t('chat.attachPhoto');
  photoBtn.setAttribute('aria-label', t('chat.attachPhoto'));
  photoBtn.addEventListener('click', () => fileInput.click());

  const emojiBtn = el('button', 'btn btn--sm btn--ghost', '😊');
  emojiBtn.type = 'button';
  emojiBtn.title = t('chat.emojiPicker');
  emojiBtn.setAttribute('aria-label', t('chat.emojiPicker'));
  emojiBtn.addEventListener('click', () => {
    s.emojiPopoverMode = s.emojiPopoverMode?.kind === 'composer' ? null : { kind: 'composer' };
    actions.redrawComposer();
  });

  const textarea = document.createElement('textarea');
  textarea.className = 'chat-composer__input';
  textarea.rows = 1;
  textarea.placeholder = t('chat.messagePlaceholder');
  textarea.value = s.draftText;
  textarea.addEventListener('input', () => {
    s.draftText = textarea.value;
  });
  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !isImeComposing(e)) {
      e.preventDefault();
      void actions.handleSend();
    }
  });

  const sendBtn = el('button', 'btn btn--sm btn--primary', t('chat.send'));
  sendBtn.type = 'submit';
  sendBtn.disabled = s.sending;
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    void actions.handleSend();
  });
  form.append(fileInput, photoBtn, emojiBtn, textarea, sendBtn);
  wrap.append(form);
  dom.composerAreaEl.append(wrap);
}

function buildChatSkeleton(
  container: HTMLElement,
  readOnly: boolean,
  onNewChat: () => void,
  onBack: () => void,
): ChatDom {
  const page = el('div', 'chat-page app-page app-page--full');
  page.dataset.composition = 'full';
  const shell = el('div', 'chat-shell');
  shell.dataset.mobilePane = 'list';

  const sidebar = el('aside', 'chat-sidebar');
  const sidebarHeader = el('div', 'chat-sidebar__header');
  sidebarHeader.append(el('h1', 'chat-sidebar__title', t('chat.title')));
  if (!readOnly) {
    const newBtn = el('button', 'btn btn--sm btn--primary', `+ ${t('chat.newChat')}`);
    newBtn.type = 'button';
    newBtn.addEventListener('click', onNewChat);
    sidebarHeader.append(newBtn);
  }
  const convListEl = el('div', 'chat-conv-list page-scrollport');
  sidebar.append(sidebarHeader, convListEl);

  const thread = el('section', 'chat-thread');
  const threadHeader = el('header', 'chat-thread__header');
  const backBtn = el('button', 'btn btn--sm btn--ghost chat-thread__back', `← ${t('chat.backToList')}`);
  backBtn.type = 'button';
  backBtn.addEventListener('click', onBack);

  const threadAvatarSlot = el('div');
  const threadMeta = el('div', 'chat-thread__meta');
  const threadTitleEl = el('h2', 'chat-thread__title');
  const threadSubtitleEl = el('p', 'chat-thread__subtitle');
  threadMeta.append(threadTitleEl, threadSubtitleEl);
  const threadActionsSlot = el('div');
  threadHeader.append(backBtn, threadAvatarSlot, threadMeta, threadActionsSlot);

  const messagesEl = el('div', 'chat-messages page-scrollport');
  const composerAreaEl = el('div');
  thread.append(threadHeader, messagesEl, composerAreaEl);
  shell.append(sidebar, thread);
  page.append(shell);
  container.replaceChildren(page);
  return { page, shell, convListEl, threadAvatarSlot, threadTitleEl, threadSubtitleEl, threadActionsSlot, messagesEl, composerAreaEl };
}

function connectLiveStream(
  isAlive: () => boolean,
  getActiveConvId: () => number | null,
  onRefreshConvs: () => Promise<void>,
  onRefreshMsgs: () => Promise<void>,
  signal?: AbortSignal,
): void {
  let pollTimer: number | null = null;
  let eventSource: EventSource | null = null;

  const startPolling = () => {
    if (pollTimer !== null) return;
    pollTimer = window.setInterval(() => {
      if (!isAlive()) return;
      void onRefreshConvs();
      void onRefreshMsgs();
    }, POLL_FALLBACK_MS);
  };
  const stopPolling = () => {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  if (typeof EventSource === 'function') {
    try {
      eventSource = new EventSource('/api/v1/chat/events', { withCredentials: true });
      eventSource.addEventListener('connected', () => stopPolling());
      const onEvent = (ev: MessageEvent) => {
        if (!isAlive()) return;
        let payload: { conversation_id?: number } = {};
        try { payload = JSON.parse(ev.data || '{}'); } catch { /* ignore */ }
        void onRefreshConvs();
        if (!payload.conversation_id || payload.conversation_id === getActiveConvId()) void onRefreshMsgs();
      };
      for (const name of ['message:new', 'message:updated', 'message:deleted', 'reaction:updated', 'read:updated', 'conversation:updated']) {
        eventSource.addEventListener(name, onEvent);
      }
      eventSource.onerror = () => startPolling();
    } catch {
      startPolling();
    }
  } else {
    startPolling();
  }

  signal?.addEventListener('abort', () => {
    stopPolling();
    eventSource?.close();
    eventSource = null;
  });
}

function createChatActions(s: ChatState, dom: ChatDom, isAlive: () => boolean): ChatActions & { refreshActiveMessages: () => Promise<void> } {
  async function markRead(convId: number): Promise<void> {
    if (s.readOnly) return;
    const latest = s.messages.length > 0 ? s.messages[s.messages.length - 1].id : null;
    try {
      const res = await api.post(`/chat/conversations/${convId}/read`, latest ? { message_id: latest } : {});
      if (!isAlive()) return;
      s.conversations = s.conversations.map((c) => (c.id === convId ? { ...c, unread_count: 0 } : c));
      renderConversationListView(s, dom, actions);
      const total = typeof res?.data?.total_unread === 'number'
        ? res.data.total_unread
        : s.conversations.reduce((sum, c) => sum + (Number(c.unread_count) || 0), 0);
      setNavBadge('/chat', total, (count) => (count > 0 ? t('chat.navLabelUnread', { count }) : t('nav.chat')), 'accent');
    } catch { /* non-fatal */ }
  }

  async function refreshActiveMessages(): Promise<void> {
    if (!s.activeConvId) return;
    const targetId = s.activeConvId;
    try {
      const res = await api.get(`/chat/conversations/${targetId}/messages?limit=50`);
      if (!isAlive() || s.activeConvId !== targetId) return;
      const prevLast = s.messages.length > 0 ? s.messages[s.messages.length - 1].id : 0;
      s.messages = res?.data || [];
      s.hasMoreOlder = Boolean(res?.meta?.has_more);
      const nextLast = s.messages.length > 0 ? s.messages[s.messages.length - 1].id : 0;
      renderMessagesView(s, dom, actions, { scrollToBottom: nextLast > prevLast });
      if (nextLast > prevLast) await markRead(targetId);
    } catch { /* ignore transient */ }
  }

  const actions: ChatActions & { refreshActiveMessages: () => Promise<void> } = {
    refreshActiveMessages,
    redrawMessages: (opts) => renderMessagesView(s, dom, actions, opts),
    redrawComposer: () => renderComposerView(s, dom, actions),
    refreshConversations: async ({ silent = false } = {}) => {
      try {
        const res = await api.get('/chat/conversations');
        if (!isAlive()) return;
        s.conversations = res?.data || [];
        updateUnreadNavBadge(s.conversations);
        renderConversationListView(s, dom, actions);
        renderThreadHeaderView(s, dom, actions);
      } catch {
        if (!silent) showToast(t('chat.loadFailed'), 'danger');
      }
    },
    selectConversation: async (convId, { openMobileThread = false } = {}) => {
      s.activeConvId = convId;
      s.replyTo = null;
      s.editingMessageId = null;
      s.pendingPhotos = [];
      s.emojiPopoverMode = null;
      if (openMobileThread) {
        s.mobilePane = 'thread';
        dom.shell.dataset.mobilePane = 'thread';
      }
      renderConversationListView(s, dom, actions);
      renderThreadHeaderView(s, dom, actions);
      renderComposerView(s, dom, actions);
      try {
        const res = await api.get(`/chat/conversations/${convId}/messages?limit=50`);
        if (!isAlive() || s.activeConvId !== convId) return;
        s.messages = res?.data || [];
        s.hasMoreOlder = Boolean(res?.meta?.has_more);
        renderMessagesView(s, dom, actions, { scrollToBottom: true });
        await markRead(convId);
      } catch {
        showToast(t('chat.loadFailed'), 'danger');
      }
    },
    loadOlderMessages: async () => {
      if (!s.activeConvId || s.messages.length === 0) return;
      try {
        const res = await api.get(`/chat/conversations/${s.activeConvId}/messages?before=${s.messages[0].id}&limit=50`);
        if (!isAlive()) return;
        s.messages = [...(res?.data || []), ...s.messages];
        s.hasMoreOlder = Boolean(res?.meta?.has_more);
        renderMessagesView(s, dom, actions);
      } catch {
        showToast(t('chat.loadFailed'), 'danger');
      }
    },
    handleFilePick: async (fileList) => {
      if (!fileList || fileList.length === 0) return;
      for (const file of [...fileList]) {
        if (s.pendingPhotos.length >= MAX_ATTACHMENTS) { showToast(t('chat.maxPhotos'), 'warning'); break; }
        if (file.size > MAX_IMAGE_BYTES) { showToast(t('chat.photoTooLarge'), 'warning'); continue; }
        try {
          s.pendingPhotos = [...s.pendingPhotos, { file_name: file.name, data_url: await readFileAsDataUrl(file) }];
        } catch {
          showToast(t('chat.sendFailed'), 'danger');
        }
      }
      renderComposerView(s, dom, actions);
    },
    handleSend: async () => {
      if (s.sending || !s.activeConvId || s.readOnly) return;
      const text = s.draftText.trim();
      if (!text && s.pendingPhotos.length === 0) return;
      s.sending = true;
      renderComposerView(s, dom, actions);
      try {
        const res = await api.post(`/chat/conversations/${s.activeConvId}/messages`, {
          body: text,
          reply_to_message_id: s.replyTo?.id ?? null,
          attachments: s.pendingPhotos,
        });
        if (!isAlive()) return;
        s.draftText = '';
        s.replyTo = null;
        s.pendingPhotos = [];
        s.emojiPopoverMode = null;
        if (res?.data && !s.messages.some((m) => m.id === res.data.id)) s.messages = [...s.messages, res.data];
        await reloadAfterSave(() => actions.refreshConversations({ silent: true }));
        renderMessagesView(s, dom, actions, { scrollToBottom: true });
      } catch {
        showToast(t('chat.sendFailed'), 'danger');
      } finally {
        s.sending = false;
        if (isAlive()) renderComposerView(s, dom, actions);
      }
    },
    submitEdit: async (messageId, newBody) => {
      const trimmed = newBody.trim();
      if (!trimmed) return;
      try {
        const res = await api.patch(`/chat/messages/${messageId}`, { body: trimmed });
        if (!isAlive()) return;
        s.editingMessageId = null;
        if (res?.data) s.messages = s.messages.map((m) => (m.id === messageId ? res.data : m));
        renderMessagesView(s, dom, actions);
        await reloadAfterSave(() => actions.refreshConversations({ silent: true }));
      } catch {
        showToast(t('chat.sendFailed'), 'danger');
      }
    },
    handleDeleteMessage: async (messageId) => {
      try {
        const res = await api.delete(`/chat/messages/${messageId}`);
        if (!isAlive()) return;
        if (res?.data) s.messages = s.messages.map((m) => (m.id === messageId ? res.data : m));
        renderMessagesView(s, dom, actions);
        await reloadAfterSave(() => actions.refreshConversations({ silent: true }));
      } catch {
        showToast(t('chat.sendFailed'), 'danger');
      }
    },
    handleToggleReaction: async (messageId, emoji) => {
      if (s.readOnly) return;
      try {
        const res = await api.post(`/chat/messages/${messageId}/reactions`, { emoji });
        if (!isAlive()) return;
        if (res?.data?.reactions) {
          s.messages = s.messages.map((m) => (m.id === messageId ? { ...m, reactions: res.data.reactions } : m));
          renderMessagesView(s, dom, actions);
        }
      } catch {
        showToast(t('chat.sendFailed'), 'danger');
      }
    },
  };
  return actions;
}

export async function render(
  container: HTMLElement,
  { user, signal }: { user: ChatUser | null; signal?: AbortSignal },
): Promise<void> {
  if (signal?.aborted) return;

  const s: ChatState = {
    meId: Number(user?.id || 0),
    meIsAdmin: user?.role === 'admin',
    readOnly: isNavModuleReadOnly('chat'),
    conversations: [],
    members: [],
    activeConvId: null,
    messages: [],
    hasMoreOlder: false,
    replyTo: null,
    editingMessageId: null,
    pendingPhotos: [],
    emojiPopoverMode: null,
    mobilePane: 'list',
    sending: false,
    draftText: '',
  };

  let actions!: ChatActions & { refreshActiveMessages: () => Promise<void> };
  const dom = buildChatSkeleton(
    container,
    s.readOnly,
    () => openNewChatModal(s.members, s.meId, async (id) => {
      await actions.refreshConversations({ silent: true });
      await actions.selectConversation(id, { openMobileThread: true });
    }),
    () => {
      s.mobilePane = 'list';
      dom.shell.dataset.mobilePane = 'list';
    },
  );
  const isAlive = () => !signal?.aborted && container.contains(dom.page);
  actions = createChatActions(s, dom, isAlive);

  try {
    const [convRes, membersRes] = await Promise.all([api.get('/chat/conversations'), api.get('/chat/members')]);
    if (!isAlive()) return;
    s.conversations = convRes?.data || [];
    s.members = membersRes?.data || [];
    updateUnreadNavBadge(s.conversations);
    renderConversationListView(s, dom, actions);
    const requestedId = Number(new URLSearchParams(window.location.search).get('c'));
    const initial = s.conversations.find((c) => c.id === requestedId) ?? s.conversations[0] ?? null;
    if (initial) {
      await actions.selectConversation(initial.id, { openMobileThread: Boolean(requestedId) });
    } else {
      renderThreadHeaderView(s, dom, actions);
      renderMessagesView(s, dom, actions);
      renderComposerView(s, dom, actions);
    }
    connectLiveStream(isAlive, () => s.activeConvId, () => actions.refreshConversations({ silent: true }), actions.refreshActiveMessages, signal);
  } catch (err) {
    console.error('[Chat] Load failed:', err);
    showToast(t('chat.loadFailed'), 'danger');
  }
}
