// Модальные окна, тосты, подтверждения, запрос пароля. Без inline-обработчиков.
import { html, setHtml } from './util.js';
import { Sound } from './sound.js';

let modalSeq = 0;
const openModals = new Set(); // функции close() открытых окон — чтобы закрыть всё при выходе/истечении сессии

/** Закрыть все модальные окна (например, сессия истекла и показывается экран входа). */
export function closeAllModals() {
  Array.from(openModals).forEach((close) => close(undefined));
}

/**
 * Открыть модальное окно.
 * build(body, close) заполняет содержимое. Возвращает { el, close, done } (done — Promise c результатом close(v)).
 */
export function openModal({ title, cls = '', build, onClose, labelledBy, wide = false }) {
  const id = 'mdl' + (++modalSeq);
  const prevFocus = document.activeElement;
  const ov = document.createElement('div');
  ov.className = 'm-overlay';
  setHtml(ov, html`<div class="m-card ${cls} ${wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-labelledby="${labelledBy || id + '-t'}">
      <div class="m-head"><h2 class="m-title" id="${id}-t">${title || ''}</h2>
        <button type="button" class="m-x" data-m="close" aria-label="Закрыть">✕</button></div>
      <div class="m-body"></div></div>`);
  const card = ov.querySelector('.m-card');
  const body = ov.querySelector('.m-body');
  let resolve;
  const done = new Promise((r) => { resolve = r; });
  let closed = false;
  function close(v) {
    if (closed) return;
    closed = true;
    openModals.delete(close);
    document.removeEventListener('keydown', onKey, true);
    ov.classList.add('leaving');
    const fin = () => { ov.remove(); if (prevFocus && prevFocus.focus) try { prevFocus.focus(); } catch { /* */ } };
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) fin();
    else setTimeout(fin, 160);
    onClose && onClose(v);
    resolve(v);
  }
  function onKey(e) {
    if (e.key === 'Escape') { e.stopPropagation(); close(undefined); }
    else if (e.key === 'Tab') {
      const f = focusables(card);
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  }
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(undefined); });
  ov.querySelector('[data-m="close"]').addEventListener('click', () => close(undefined));
  document.addEventListener('keydown', onKey, true);
  openModals.add(close);
  build && build(body, close, card);
  document.getElementById('overlays').appendChild(ov);
  requestAnimationFrame(() => {
    const auto = card.querySelector('[autofocus]') || focusables(body)[0] || card.querySelector('.m-x');
    auto && auto.focus();
  });
  return { el: ov, card, body, close, done };
}

function focusables(root) {
  return Array.from(root.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),iframe,[tabindex]:not([tabindex="-1"])'))
    .filter((el) => el.offsetParent !== null || el === document.activeElement);
}

/** Подтверждение (Да/Нет). → Promise<boolean> */
export function confirmDialog({ title = 'Подтвердите действие', text = '', ok = 'Подтвердить', danger = false }) {
  const m = openModal({
    title,
    cls: 'm-small',
    build(body, close) {
      setHtml(body, html`<p class="m-text">${text}</p>
        <div class="m-actions"><button type="button" class="btn ghost" data-m="no">Отмена</button>
        <button type="button" class="btn ${danger ? 'danger' : 'primary'}" data-m="yes" autofocus>${ok}</button></div>`);
      body.querySelector('[data-m="no"]').addEventListener('click', () => close(false));
      body.querySelector('[data-m="yes"]').addEventListener('click', () => close(true));
    },
  });
  return m.done.then((v) => !!v);
}

/** Запрос текста (например, заметка к перезапуску шага). → Promise<string|null> */
export function promptText({ title, label, placeholder = '', ok = 'Готово', multiline = true, value = '', hint = '' }) {
  const m = openModal({
    title,
    cls: 'm-small',
    build(body, close) {
      setHtml(body, html`<form class="form" novalidate>
        <label class="fld"><span class="fld-l">${label}</span>
          ${multiline
            ? html`<textarea class="inp" rows="4" name="v" placeholder="${placeholder}" autofocus>${value}</textarea>`
            : html`<input class="inp" name="v" placeholder="${placeholder}" value="${value}" autofocus>`}
        </label>
        ${hint ? html`<p class="fld-h">${hint}</p>` : ''}
        <div class="m-actions"><button type="button" class="btn ghost" data-m="no">Отмена</button>
        <button type="submit" class="btn primary">${ok}</button></div></form>`);
      const f = body.querySelector('form');
      body.querySelector('[data-m="no"]').addEventListener('click', () => close(null));
      f.addEventListener('submit', (e) => { e.preventDefault(); close(f.v.value); });
    },
  });
  return m.done.then((v) => (v == null ? null : String(v)));
}

/** Запрос пароля для подтверждения действия (если нет passkey). → Promise<string|null> */
export function promptPassword({ error = '' } = {}) {
  const m = openModal({
    title: 'Подтвердите действие',
    cls: 'm-small',
    build(body, close) {
      setHtml(body, html`<form class="form" novalidate>
        <p class="m-text">Это действие требует повторного подтверждения. Введите пароль от студии.</p>
        <label class="fld"><span class="fld-l">Пароль</span>
          <input class="inp" type="password" name="pw" autocomplete="current-password" required autofocus></label>
        <p class="form-err" role="alert" aria-live="assertive">${error}</p>
        <p class="fld-h">Совет: включите вход по Face ID / отпечатку в профиле — подтверждать станет быстрее.</p>
        <div class="m-actions"><button type="button" class="btn ghost" data-m="no">Отмена</button>
        <button type="submit" class="btn primary">Подтвердить</button></div></form>`);
      const f = body.querySelector('form');
      body.querySelector('[data-m="no"]').addEventListener('click', () => close(null));
      f.addEventListener('submit', (e) => {
        e.preventDefault();
        const v = f.pw.value;
        if (!v) { f.querySelector('.form-err').textContent = 'Введите пароль.'; f.pw.focus(); return; }
        close(v);
      });
      if (error) Sound.play('error');
    },
  });
  return m.done.then((v) => v || null);
}

/** Короткое уведомление. kind: info | ok | warn | error */
export function toast(text, kind = 'info', ms = 4200) {
  const box = document.getElementById('toasts');
  if (!box) return;
  const t = document.createElement('div');
  t.className = 'toast ' + kind;
  t.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  setHtml(t, html`<span class="toast-t">${text}</span><button type="button" class="toast-x" aria-label="Закрыть">✕</button>`);
  const rm = () => { t.classList.add('leaving'); setTimeout(() => t.remove(), 200); };
  t.querySelector('.toast-x').addEventListener('click', rm);
  box.appendChild(t);
  if (kind === 'error') Sound.play('error');
  setTimeout(rm, kind === 'error' ? Math.max(ms, 6500) : ms);
}

/** Показать ошибку API тостом (кроме отмены подтверждения). */
export function showError(e, prefix = '') {
  if (!e) return;
  if (e.name === 'AbortError') return;
  if (e.code === 'stepup_cancelled') { toast(e.message || 'Действие отменено.', 'warn'); return; }
  toast((prefix ? prefix + ': ' : '') + (e.message || 'Ошибка'), 'error');
}
