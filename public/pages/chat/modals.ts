import { api } from '/api.js';
import { t } from '/i18n.js';
import { showToast } from '/utils/toast-show.ts';

export type ChatModalMember = {
  id: number;
  username: string;
  display_name: string;
  avatar_color: string;
  avatar_url: string | null;
};

export type ChatModalConversation = {
  id: number;
  title: string | null;
  participants: { user_id: number }[];
};

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function initials(name: string | null | undefined): string {
  const cleaned = String(name || '?').trim();
  if (!cleaned) return '?';
  const parts = cleaned.split(/\s+/);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return cleaned.slice(0, 2).toUpperCase();
}

export function createAvatar(
  name: string | null | undefined,
  color?: string | null,
  avatarUrl?: string | null,
  small = false,
): HTMLElement {
  const wrap = el('span', small ? 'chat-avatar chat-avatar--sm' : 'chat-avatar');
  if (color) wrap.style.background = color;
  if (avatarUrl) {
    const img = document.createElement('img');
    img.src = avatarUrl;
    img.alt = name || '';
    img.loading = 'lazy';
    wrap.append(img);
  } else {
    wrap.textContent = initials(name);
  }
  return wrap;
}

export function openLightbox(url: string, alt: string): void {
  const backdrop = el('div', 'chat-modal-backdrop chat-lightbox');
  const img = document.createElement('img');
  img.src = url;
  img.alt = alt;
  backdrop.append(img);
  backdrop.addEventListener('click', () => backdrop.remove());
  document.body.append(backdrop);
}

export function openNewChatModal(
  members: ChatModalMember[],
  meId: number,
  onSelectConversation: (convId: number) => Promise<void>,
): void {
  const backdrop = el('div', 'chat-modal-backdrop');
  const modal = el('div', 'chat-modal');
  modal.append(el('h2', 'chat-modal__title', t('chat.newChat')));

  const others = members.filter((m) => m.id !== meId);

  modal.append(el('h3', undefined, t('chat.newDirect')));
  const dmList = el('div', 'chat-member-list');
  for (const member of others) {
    const row = el('button', 'chat-member-row');
    row.type = 'button';
    row.append(
      createAvatar(member.display_name, member.avatar_color, member.avatar_url, true),
      el('span', undefined, member.display_name),
    );
    row.addEventListener('click', async () => {
      try {
        const res = await api.post('/chat/conversations/direct', { user_id: member.id });
        backdrop.remove();
        if (res?.data?.id) await onSelectConversation(res.data.id);
      } catch {
        showToast(t('chat.sendFailed'), 'danger');
      }
    });
    dmList.append(row);
  }
  modal.append(dmList);

  modal.append(el('h3', undefined, t('chat.newGroup')));
  const groupInput = document.createElement('input');
  groupInput.type = 'text';
  groupInput.className = 'input';
  groupInput.placeholder = t('chat.groupNamePlaceholder');
  groupInput.maxLength = 80;
  modal.append(groupInput);

  const selectedIds = new Set<number>();
  const groupList = el('div', 'chat-member-list');
  for (const member of others) {
    const label = el('label', 'chat-member-row');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.addEventListener('change', () => {
      if (cb.checked) selectedIds.add(member.id);
      else selectedIds.delete(member.id);
    });
    label.append(
      cb,
      createAvatar(member.display_name, member.avatar_color, member.avatar_url, true),
      el('span', undefined, member.display_name),
    );
    groupList.append(label);
  }
  modal.append(groupList);

  const actions = el('div', 'chat-modal__actions');
  const cancelBtn = el('button', 'btn btn--sm btn--ghost', t('common.cancel'));
  cancelBtn.type = 'button';
  cancelBtn.addEventListener('click', () => backdrop.remove());

  const createBtn = el('button', 'btn btn--sm btn--primary', t('chat.createGroup'));
  createBtn.type = 'button';
  createBtn.addEventListener('click', async () => {
    const title = groupInput.value.trim();
    if (!title || selectedIds.size === 0) return;
    try {
      const res = await api.post('/chat/conversations/group', {
        title,
        member_ids: [...selectedIds],
      });
      backdrop.remove();
      if (res?.data?.id) await onSelectConversation(res.data.id);
    } catch {
      showToast(t('chat.sendFailed'), 'danger');
    }
  });

  actions.append(cancelBtn, createBtn);
  modal.append(actions);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) backdrop.remove();
  });
  backdrop.append(modal);
  document.body.append(backdrop);
}

export function openGroupEditModal(
  conv: ChatModalConversation,
  members: ChatModalMember[],
  meId: number,
  onSaved: () => Promise<void>,
): void {
  const backdrop = el('div', 'chat-modal-backdrop');
  const modal = el('div', 'chat-modal');
  modal.append(el('h2', 'chat-modal__title', t('chat.editGroup')));

  const titleInput = document.createElement('input');
  titleInput.type = 'text';
  titleInput.className = 'input';
  titleInput.value = conv.title || '';
  titleInput.maxLength = 80;
  modal.append(titleInput);

  const currentSet = new Set(conv.participants.map((p) => p.user_id));
  const nextSet = new Set(currentSet);
  const list = el('div', 'chat-member-list');
  for (const member of members) {
    if (member.id === meId) continue;
    const label = el('label', 'chat-member-row');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = currentSet.has(member.id);
    cb.addEventListener('change', () => {
      if (cb.checked) nextSet.add(member.id);
      else nextSet.delete(member.id);
    });
    label.append(
      cb,
      createAvatar(member.display_name, member.avatar_color, member.avatar_url, true),
      el('span', undefined, member.display_name),
    );
    list.append(label);
  }
  modal.append(list);

  const actions = el('div', 'chat-modal__actions');
  const cancelBtn = el('button', 'btn btn--sm btn--ghost', t('common.cancel'));
  cancelBtn.type = 'button';
  cancelBtn.addEventListener('click', () => backdrop.remove());

  const saveBtn = el('button', 'btn btn--sm btn--primary', t('chat.saveChanges'));
  saveBtn.type = 'button';
  saveBtn.addEventListener('click', async () => {
    const add_member_ids = [...nextSet].filter((id) => !currentSet.has(id));
    const remove_member_ids = [...currentSet].filter((id) => !nextSet.has(id) && id !== meId);
    try {
      await api.patch(`/chat/conversations/${conv.id}`, {
        title: titleInput.value.trim(),
        add_member_ids,
        remove_member_ids,
      });
      backdrop.remove();
      await onSaved();
    } catch {
      showToast(t('chat.sendFailed'), 'danger');
    }
  });

  actions.append(cancelBtn, saveBtn);
  modal.append(actions);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) backdrop.remove();
  });
  backdrop.append(modal);
  document.body.append(backdrop);
}
