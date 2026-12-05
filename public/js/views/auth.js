// Экраны: первичная настройка, вход, приглашение, предложение включить passkey.
import { html, setHtml, fmtDate } from '../util.js';
import { post, loginErrorText, ApiError } from '../api.js';
import { passkeyLogin, passkeyRegister, passkeySupported, defaultDeviceName } from '../passkey.js';
import { T } from '../themes.js';
import { subscribe } from '../state.js';
import { Sound } from '../sound.js';
import { fx } from '../motion.js';

const ROLE_LABEL = { admin: 'Администратор', member: 'Участник', viewer: 'Наблюдатель' };

function brand() {
  const th = T();
  return html`<div class="auth-brand"><div class="logo-mark">${th.mark}</div>
    <div><div class="logo-t">${th.logo}</div><div class="logo-s">${th.logoSub}</div></div></div>`;
}

function shell(root, inner) {
  setHtml(root, html`<div class="auth view-in"><div class="auth-card" id="auth-card">
    <div class="auth-brand-slot">${brand()}</div>${inner}</div></div>`);
  return root.querySelector('#auth-card');
}

function themeSync(root) {
  return subscribe((w) => {
    if (w !== 'theme') return;
    const slot = root.querySelector('.auth-brand-slot');
    if (slot) setHtml(slot, brand());
  });
}

function setBusy(form, busy, label) {
  form.querySelectorAll('button,input').forEach((el) => { el.disabled = busy; });
  const b = form.querySelector('button[type="submit"]');
  if (b) {
    if (busy) { b.dataset.l = b.textContent; b.textContent = label || 'Подождите…'; }
    else if (b.dataset.l) b.textContent = b.dataset.l;
  }
  form.setAttribute('aria-busy', busy ? 'true' : 'false');
}

function showErr(form, text) {
  const el = form.querySelector('.form-err');
  if (el) el.textContent = text || '';
  if (text) { Sound.play('error'); fx(form.closest('.auth-card'), 'fx-shake'); }
}

function pwProblem(a, b) {
  if (a.length < 12) return 'Пароль должен быть не короче 12 символов.';
  if (a !== b) return 'Пароли не совпадают.';
  return '';
}

// ── Вход ─────────────────────────────────────────────────────────────────────
export function mountLogin(root, params, ctx) {
  const pk = passkeySupported();
  const card = shell(root, html`
    <h1 class="auth-h">Вход в студию</h1>
    <p class="auth-p">Оркестратор и команда агентов для Milliy 3.0</p>
    <form class="form" id="login-form" novalidate>
      <label class="fld"><span class="fld-l">Email</span>
        <input class="inp" type="email" name="email" autocomplete="username" inputmode="email" required autofocus></label>
      <label class="fld"><span class="fld-l">Пароль</span>
        <input class="inp" type="password" name="password" autocomplete="current-password" required></label>
      <p class="form-err" role="alert" aria-live="assertive"></p>
      <button type="submit" class="btn primary wide">Войти</button>
    </form>
    ${pk ? html`<div class="auth-or"><span>или</span></div>
      <button type="button" class="btn ghost wide passkey-btn" data-action="passkey">
        <span class="pk-ic" aria-hidden="true">◉</span>Войти с Face ID или отпечатком</button>` : ''}
    <p class="auth-hint">Нет доступа? Попросите администратора прислать приглашение.</p>`);
  const form = card.querySelector('#login-form');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = form.email.value.trim();
    const password = form.password.value;
    if (!email || !password) { showErr(form, 'Введите email и пароль.'); return; }
    showErr(form, '');
    setBusy(form, true, 'Проверяем…');
    try {
      const r = await post('/api/auth/login', { email, password }, { auth: false, stepup: false });
      await ctx.loggedIn(r, { boot: true });
    } catch (err) {
      setBusy(form, false);
      showErr(form, loginErrorText(err));
      form.password.select();
    }
  });
  const pkBtn = card.querySelector('[data-action="passkey"]');
  pkBtn && pkBtn.addEventListener('click', async () => {
    showErr(form, '');
    pkBtn.disabled = true;
    try {
      const r = await passkeyLogin();
      await ctx.loggedIn(r, { boot: true });
    } catch (err) {
      pkBtn.disabled = false;
      showErr(form, err instanceof ApiError && err.status === 401 ? 'Ключ не распознан. Войдите по паролю.' : loginErrorText(err));
    }
  });
  const unsub = themeSync(root);
  return { unmount: unsub };
}

// ── Первичная настройка ──────────────────────────────────────────────────────
export function mountSetup(root, params, ctx) {
  const card = shell(root, html`
    <h1 class="auth-h">Первичная настройка</h1>
    <p class="auth-p">Создайте учётную запись администратора студии. Токен настройки задаётся на сервере (переменная SETUP_TOKEN).</p>
    <form class="form" id="setup-form" novalidate>
      <label class="fld"><span class="fld-l">Токен настройки</span>
        <input class="inp mono" name="token" autocomplete="off" spellcheck="false" required autofocus></label>
      <label class="fld"><span class="fld-l">Имя</span>
        <input class="inp" name="name" autocomplete="name" required></label>
      <label class="fld"><span class="fld-l">Email</span>
        <input class="inp" type="email" name="email" autocomplete="username" inputmode="email" required></label>
      <div class="fld-row">
        <label class="fld"><span class="fld-l">Пароль</span>
          <input class="inp" type="password" name="password" autocomplete="new-password" minlength="12" required aria-describedby="pw-h"></label>
        <label class="fld"><span class="fld-l">Повторите пароль</span>
          <input class="inp" type="password" name="password2" autocomplete="new-password" required></label>
      </div>
      <p class="fld-h" id="pw-h">Не короче 12 символов.</p>
      <p class="form-err" role="alert" aria-live="assertive"></p>
      <button type="submit" class="btn primary wide">Создать администратора</button>
    </form>`);
  const form = card.querySelector('#setup-form');
  if (params && params.token) {
    // Токен из ссылки #setup=<токен>: подставляем и убираем из адресной строки и истории
    form.token.value = params.token;
    history.replaceState(null, '', '#setup');
    form.name.focus();
  }
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const token = form.token.value.trim();
    const name = form.name.value.trim();
    const email = form.email.value.trim();
    const pw = form.password.value, pw2 = form.password2.value;
    if (!token || !name || !email) { showErr(form, 'Заполните все поля.'); return; }
    const p = pwProblem(pw, pw2);
    if (p) { showErr(form, p); return; }
    showErr(form, '');
    setBusy(form, true, 'Создаём…');
    try {
      const r = await post('/api/setup', { token, email, name, password: pw }, { auth: false, stepup: false });
      await ctx.sessionStarted(r);
      offerPasskey(card, () => ctx.loggedIn(r, { boot: true, already: true }));
    } catch (err) {
      setBusy(form, false);
      if (err.code === 'setup_done') { showErr(form, 'Студия уже настроена. Войдите.'); setTimeout(() => ctx.go('#login'), 1400); return; }
      showErr(form, err.message);
    }
  });
  const unsub = themeSync(root);
  return { unmount: unsub };
}

// ── Приглашение ──────────────────────────────────────────────────────────────
export function mountInvite(root, params, ctx) {
  const token = params.token || '';
  const card = shell(root, html`<h1 class="auth-h">Приглашение</h1><p class="auth-p" aria-live="polite">Проверяем приглашение…</p>`);
  let alive = true;
  (async () => {
    let inv;
    try {
      // Токен — в теле запроса, а не в URL (не попадает в журналы прокси и сервера)
      inv = await post('/api/invites/check', { token }, { auth: false, stepup: false });
    } catch (err) {
      inv = { valid: false, error: err.message };
    }
    if (!alive) return;
    if (!inv || !inv.valid) {
      setHtml(card, html`<div class="auth-brand-slot">${brand()}</div>
        <h1 class="auth-h">Приглашение недействительно</h1>
        <p class="auth-p">Ссылка устарела, уже использована или отозвана${inv?.expiresAt ? html` (срок до ${fmtDate(inv.expiresAt)})` : ''}. Попросите администратора прислать новое приглашение.</p>
        <a class="btn ghost wide" href="#login">Перейти ко входу</a>`);
      return;
    }
    setHtml(card, html`<div class="auth-brand-slot">${brand()}</div>
      <h1 class="auth-h">Добро пожаловать в студию</h1>
      <p class="auth-p">Вас пригласили как <b>${ROLE_LABEL[inv.role] || inv.role}</b>. Приглашение действует до ${fmtDate(inv.expiresAt)}.</p>
      <form class="form" id="inv-form" novalidate>
        <label class="fld"><span class="fld-l">Email</span>
          <input class="inp" type="email" name="email" value="${inv.email}" autocomplete="username" readonly></label>
        <label class="fld"><span class="fld-l">Имя</span>
          <input class="inp" name="name" autocomplete="name" required autofocus></label>
        <div class="fld-row">
          <label class="fld"><span class="fld-l">Пароль</span>
            <input class="inp" type="password" name="password" autocomplete="new-password" minlength="12" required aria-describedby="pw-h"></label>
          <label class="fld"><span class="fld-l">Повторите пароль</span>
            <input class="inp" type="password" name="password2" autocomplete="new-password" required></label>
        </div>
        <p class="fld-h" id="pw-h">Не короче 12 символов.</p>
        <p class="form-err" role="alert" aria-live="assertive"></p>
        <button type="submit" class="btn primary wide">Принять приглашение</button>
      </form>`);
    const form = card.querySelector('#inv-form');
    form.name.focus();
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = form.name.value.trim();
      const pw = form.password.value, pw2 = form.password2.value;
      if (!name) { showErr(form, 'Укажите имя.'); return; }
      const p = pwProblem(pw, pw2);
      if (p) { showErr(form, p); return; }
      showErr(form, '');
      setBusy(form, true, 'Создаём учётную запись…');
      try {
        const r = await post('/api/invites/accept', { token, name, password: pw }, { auth: false, stepup: false });
        await ctx.sessionStarted(r);
        offerPasskey(card, () => ctx.loggedIn(r, { boot: true, already: true }));
      } catch (err) {
        setBusy(form, false);
        showErr(form, err.message);
      }
    });
  })();
  const unsub = themeSync(root);
  return { unmount: () => { alive = false; unsub(); } };
}

// ── Предложение включить passkey ─────────────────────────────────────────────
function offerPasskey(card, next) {
  if (!passkeySupported()) { next(); return; }
  setHtml(card, html`<div class="auth-brand-slot">${brand()}</div>
    <div class="pk-offer">
      <div class="pk-badge" aria-hidden="true">◉</div>
      <h1 class="auth-h">Включить вход по Face ID / отпечатку?</h1>
      <p class="auth-p">Passkey хранится на этом устройстве. Вход и подтверждение важных действий (утверждение плана, удаление) — одним касанием, без пароля.</p>
      <form class="form" id="pk-form" novalidate>
        <label class="fld"><span class="fld-l">Название устройства</span>
          <input class="inp" name="dev" value="${defaultDeviceName()}" maxlength="60"></label>
        <p class="form-err" role="alert" aria-live="assertive"></p>
        <button type="submit" class="btn primary wide">Включить</button>
        <button type="button" class="btn ghost wide" data-action="later">Позже</button>
      </form>
    </div>`);
  const form = card.querySelector('#pk-form');
  form.querySelector('button[type="submit"]').focus();
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    showErr(form, '');
    setBusy(form, true, 'Ждём подтверждения устройства…');
    try {
      await passkeyRegister(form.dev.value.trim());
      Sound.play('approve');
      next();
    } catch (err) {
      setBusy(form, false);
      showErr(form, err.message);
    }
  });
  form.querySelector('[data-action="later"]').addEventListener('click', () => next());
}
