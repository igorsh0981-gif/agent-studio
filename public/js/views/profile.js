// Профиль: данные, бюджет, passkeys, пароль, Telegram, выход.
import { html, setHtml, fmtDate, fmtUsd, initials } from '../util.js';
import { get, post, del } from '../api.js';
import { store, setUser } from '../state.js';
import { passkeyRegister, passkeySupported, defaultDeviceName } from '../passkey.js';
import { toast, showError, confirmDialog } from '../ui.js';
import { Sound } from '../sound.js';
import { installState, promptInstall, onPwaChange } from '../pwa.js';

const ROLE_LABEL = { admin: 'Администратор', member: 'Участник', viewer: 'Наблюдатель' };

let root, ctx, alive, data = null, link = null, linkTimer = 0, offPwa = null;

export function mountProfile(r, params, c) {
  root = r;
  ctx = c;
  alive = true;
  setHtml(root, html`<div class="page view-in" id="profile">
    <header class="page-top">
      <button type="button" class="hbtn" data-action="back">← Студия</button>
      <div class="tb-txt"><h1 class="tb-t">Профиль</h1><div class="tb-s">Учётная запись, устройства входа и Telegram</div></div>
    </header>
    <div class="rule"></div>
    <section class="page-body" id="pf-body"><div class="arch-empty">Загрузка…</div></section>
  </div>`);
  const page = root.querySelector('#profile');
  page.addEventListener('click', onClick);
  page.addEventListener('submit', onSubmit);
  load();
  offPwa = onPwaChange(() => { if (alive && data) render(); });
  return { unmount() { alive = false; clearInterval(linkTimer); if (offPwa) offPwa(); root = null; } };
}

async function load() {
  try {
    data = await get('/api/me');
    if (!alive) return;
    if (data.user) setUser({ ...store.user, ...data.user });
    render();
  } catch (e) {
    if (!alive) return;
    setHtml(root.querySelector('#pf-body'), html`<div class="arch-empty err">${e.message}<button type="button" class="arch-load-btn" data-action="reload">Повторить</button></div>`);
  }
}

function render() {
  const u = data.user || store.user || {};
  const keys = data.passkeys || [];
  const budget = Number(u.monthlyBudgetUsd) || 0;
  const spent = Number(u.spentThisMonthUsd) || 0;
  const pct = budget > 0 ? Math.min(100, (spent / budget) * 100) : 0;
  const pk = passkeySupported();
  setHtml(root.querySelector('#pf-body'), html`<div class="grid2">
    <div class="card">
      <div class="pf-head"><span class="pf-av" aria-hidden="true">${initials(u.name)}</span>
        <div><div class="pf-name">${u.name}</div><div class="u-mail">${u.email}</div><div class="u-flags"><span class="flag">${ROLE_LABEL[u.role] || u.role}</span></div></div></div>
      <div class="pf-budget">
        <div class="pf-bh"><span>Расход в этом месяце</span><b>${fmtUsd(spent, 2)} из ${budget ? fmtUsd(budget, 2) : '—'}</b></div>
        <span class="bar big ${pct >= 100 ? 'over' : pct >= 80 ? 'warn' : ''}"><i style="width:${pct.toFixed(1)}%"></i></span>
        <p class="fld-h">${budget ? `Остаток: ${fmtUsd(Math.max(0, budget - spent), 2)}. Бюджет задаёт администратор.` : 'Бюджет не задан — обратитесь к администратору.'}</p>
      </div>
      <div class="pf-meta"><div class="crow"><span>Учётная запись создана</span><b>${fmtDate(u.createdAt)}</b></div>
        <div class="crow"><span>Последний вход</span><b>${fmtDate(u.lastLoginAt)}</b></div></div>
      <div class="m-actions left">
        <button type="button" class="btn ghost" data-action="logout">Выйти</button>
        <button type="button" class="btn danger" data-action="logout-all">Выйти на всех устройствах</button>
      </div>
    </div>

    <div class="card">
      <div class="card-h"><h2>Вход по Face ID / отпечатку</h2><span class="muted">${keys.length}</span></div>
      ${keys.length ? html`<ul class="list">${keys.map((k) => html`<li class="li"><span class="pk-ic" aria-hidden="true">◉</span>
          <div class="li-main"><div class="u-name">${k.name || 'Устройство'}</div><div class="u-mail">добавлен ${fmtDate(k.createdAt)} · использован ${fmtDate(k.lastUsedAt)}</div></div>
          <button type="button" class="btn danger sm" data-action="del-key" data-id="${k.id}" aria-label="Удалить ${k.name || 'устройство'}">Удалить</button></li>`)}</ul>`
        : html`<p class="muted">Passkey ещё не добавлен — подтверждение важных действий идёт по паролю.</p>`}
      ${pk ? html`<form class="form inline-form" id="pk-form" novalidate>
          <label class="fld"><span class="fld-l">Название устройства</span><input class="inp" name="dev" value="${defaultDeviceName()}" maxlength="60"></label>
          <button type="submit" class="btn primary">+ Добавить устройство</button></form>`
        : html`<p class="fld-h">Этот браузер не поддерживает passkey.</p>`}
    </div>

    <div class="card">
      <div class="card-h"><h2>Смена пароля</h2></div>
      <form class="form" id="pw-form" novalidate>
        <input type="text" name="username" autocomplete="username" value="${u.email}" hidden>
        <label class="fld"><span class="fld-l">Текущий пароль</span><input class="inp" type="password" name="current" autocomplete="current-password" required></label>
        <div class="fld-row">
          <label class="fld"><span class="fld-l">Новый пароль</span><input class="inp" type="password" name="next" autocomplete="new-password" minlength="12" required></label>
          <label class="fld"><span class="fld-l">Повторите новый</span><input class="inp" type="password" name="next2" autocomplete="new-password" required></label>
        </div>
        <p class="fld-h">Не короче 12 символов.</p>
        <label class="tgl"><input type="checkbox" name="revoke"><span>Отозвать все устройства входа (Face ID / отпечаток) и привязку Telegram</span></label>
        <p class="form-err" role="alert" aria-live="assertive"></p>
        <div class="m-actions"><button type="submit" class="btn primary">Сменить пароль</button></div>
      </form>
    </div>

    <div class="card">
      <div class="card-h"><h2>Приложение на телефоне</h2>${installState() === 'installed' ? html`<span class="pill active">установлено</span>` : ''}</div>
      ${installBlock()}
    </div>

    <div class="card">
      <div class="card-h"><h2>Telegram</h2>${u.telegramLinked ? html`<span class="pill active">привязан</span>` : html`<span class="pill">не привязан</span>`}</div>
      <p class="muted">${store.telegramBot ? html`Бот @${store.telegramBot} присылает уведомления о готовых планах и позволяет утверждать их в Mini App.` : 'Уведомления о планах и утверждение в Mini App.'}</p>
      ${u.telegramLinked
        ? html`<div class="m-actions left"><button type="button" class="btn danger" data-action="tg-unlink">Отвязать Telegram</button></div>`
        : html`<div id="tg-link" aria-live="polite">${link ? linkBlock() : html`<div class="m-actions left"><button type="button" class="btn primary" data-action="tg-link">Привязать Telegram</button></div>`}</div>`}
    </div>
  </div>`);
  if (link) tickLink();
}

function installBlock() {
  const st = installState();
  if (st === 'installed') return html`<p class="muted">Студия уже открыта как приложение.</p>`;
  if (st === 'prompt') {
    return html`<p class="muted">Иконка студии появится на главном экране, студия будет открываться отдельным окном.</p>
      <div class="m-actions left"><button type="button" class="btn primary" data-action="pwa-install">Установить как приложение</button></div>`;
  }
  if (st === 'ios') {
    return html`<p class="muted">В Safari нажмите «Поделиться» <span aria-hidden="true">⎋</span> → «На экран «Домой»» → «Добавить». Иконка студии появится на главном экране.</p>`;
  }
  return html`<p class="muted">Откройте меню браузера и выберите «Установить приложение» или «Добавить на главный экран».</p>`;
}

function linkBlock() {
  return html`<div class="link-once">
    <div class="tg-code" aria-label="Код привязки">${link.code}</div>
    <p class="fld-h">Откройте бота по ссылке и нажмите «Start» — код подставится сам. Действует до <b class="tg-exp">${fmtDate(link.expiresAt)}</b>.</p>
    <div class="m-actions left"><a class="btn primary" href="${link.deepLink}" target="_blank" rel="noopener noreferrer">Открыть в Telegram</a>
      <button type="button" class="btn ghost" data-action="tg-check">Я привязал — проверить</button></div>
  </div>`;
}

function tickLink() {
  clearInterval(linkTimer);
  linkTimer = setInterval(() => {
    if (!link || !root) { clearInterval(linkTimer); return; }
    if (Date.parse(link.expiresAt) < Date.now()) {
      link = null;
      clearInterval(linkTimer);
      toast('Срок кода привязки истёк. Получите новый.', 'warn');
      render();
    }
  }, 5000);
}

async function onClick(e) {
  const b = e.target.closest('[data-action]');
  if (!b) return;
  const a = b.dataset.action;
  try {
    if (a === 'back') ctx.go('#studio');
    else if (a === 'pwa-install') { if (await promptInstall()) toast('Готово: студия установлена на устройство.', 'ok'); render(); }
    else if (a === 'reload') load();
    else if (a === 'logout') { await post('/api/auth/logout', {}); ctx.loggedOut(); }
    else if (a === 'logout-all') {
      const ok = await confirmDialog({ title: 'Выйти на всех устройствах?', text: 'Все сессии, включая эту, будут закрыты.', ok: 'Выйти везде', danger: true });
      if (!ok) return;
      await post('/api/auth/logout-all', {});
      ctx.loggedOut();
    } else if (a === 'del-key') {
      const ok = await confirmDialog({ title: 'Удалить устройство?', text: 'Вход с этого устройства по биометрии станет невозможен.', ok: 'Удалить', danger: true });
      if (!ok) return;
      await del('/api/me/passkeys/' + encodeURIComponent(b.dataset.id));
      toast('Устройство удалено.', 'ok');
      await load();
    } else if (a === 'tg-link') {
      b.disabled = true;
      link = await post('/api/me/telegram/link', {});
      Sound.play('artifact');
      render();
    } else if (a === 'tg-check') {
      await load();
      if (data.user?.telegramLinked) { link = null; toast('Telegram привязан.', 'ok'); Sound.play('approve'); render(); }
      else toast('Пока не привязан. Откройте бота и нажмите «Start».', 'warn');
    } else if (a === 'tg-unlink') {
      const ok = await confirmDialog({ title: 'Отвязать Telegram?', text: 'Уведомления и утверждение планов в Mini App перестанут работать.', ok: 'Отвязать', danger: true });
      if (!ok) return;
      await del('/api/me/telegram');
      toast('Telegram отвязан.', 'ok');
      await load();
    }
  } catch (err) {
    b.disabled = false;
    showError(err);
  }
}

async function onSubmit(e) {
  e.preventDefault();
  const f = e.target;
  if (f.id === 'pk-form') {
    const btn = f.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      await passkeyRegister(f.dev.value.trim());
      toast('Устройство добавлено.', 'ok');
      Sound.play('approve');
      setUser({ ...store.user, hasPasskey: true });
      await load();
    } catch (err) { btn.disabled = false; showError(err, 'Не удалось добавить устройство'); }
  }
  if (f.id === 'pw-form') {
    const err = f.querySelector('.form-err');
    err.textContent = '';
    if (f.next.value.length < 12) { err.textContent = 'Новый пароль должен быть не короче 12 символов.'; return; }
    if (f.next.value !== f.next2.value) { err.textContent = 'Пароли не совпадают.'; return; }
    const btn = f.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      const revokeFactors = !!(f.revoke && f.revoke.checked);
      await post('/api/me/password', { current: f.current.value, next: f.next.value, revokeFactors }, { auth: false });
      f.reset();
      toast(revokeFactors ? 'Пароль изменён, устройства входа и Telegram отозваны.' : 'Пароль изменён.', 'ok');
      if (revokeFactors) load();
      Sound.play('approve');
    } catch (e2) {
      err.textContent = e2.status === 401 || e2.status === 403 ? (e2.message || 'Текущий пароль неверен.') : e2.message;
      Sound.play('error');
    } finally { btn.disabled = false; }
  }
}
