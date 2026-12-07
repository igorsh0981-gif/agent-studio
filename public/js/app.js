// Точка входа: роутинг по hash, загрузка состояния авторизации, переключатель тем и звука.
import { get, setCsrf, setUnauthorizedHandler, refreshCsrf } from './api.js';
import { store, setTheme, setUser, setAgents, subscribe } from './state.js';
import { Sound } from './sound.js';
import { swapView, bootSequence, reduced } from './motion.js';
import { mountLogin, mountSetup, mountInvite } from './views/auth.js';
import { mountStudio, forgetLocalFound, forgetShots } from './views/studio.js';
import { purgeMaskTables } from './masking.js';
import { mountCabinet } from './views/cabinet.js';
import { mountProfile } from './views/profile.js';
import { THEMES } from './themes.js';
import { toast, closeAllModals } from './ui.js';
import { closeArchive } from './views/archive.js';
import { initPwa } from './pwa.js';

// Оверлеи (архив, окна) не должны оставаться поверх экрана входа и перехватывать клики
function closeOverlays() {
  closeArchive();
  closeAllModals();
}
// Выход или истечение сессии: реальные значения (таблицы масок) не остаются на общем компьютере
function forgetSensitive() {
  purgeMaskTables({ all: true });
  forgetLocalFound();
  forgetShots();
}
// Файл, брошенный мимо поля задачи, не должен открываться вместо студии (и уводить со страницы)
function blockFileDrop(e) {
  if (e.defaultPrevented || !e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
  e.preventDefault();
  if (e.type === 'dragover') e.dataTransfer.dropEffect = 'none';
}
window.addEventListener('dragover', blockFileDrop);
window.addEventListener('drop', blockFileDrop);

const root = document.getElementById('root');
let current = null; // { name, view }
let intended = null;
let booted = false;
let quietNav = false; // смена экрана под оверлеем «загрузки систем» — без перехода

// Битая %-последовательность в ссылке не должна ронять роутер (пустой экран)
function dec(s) { try { return decodeURIComponent(s); } catch { return s; } }

function parse(hash) {
  const h = (hash || '').replace(/^#/, '');
  if (h.startsWith('invite=')) return { name: 'invite', params: { token: dec(h.slice(7)) } };
  if (h.startsWith('run=')) return { name: 'studio', params: { runId: dec(h.slice(4)) } };
  if (h.startsWith('cabinet')) return { name: 'cabinet', params: { tab: h.split('/')[1] || 'users' } };
  if (h === 'profile') return { name: 'profile', params: {} };
  if (h === 'login') return { name: 'login', params: {} };
  // #setup=<токен> — ссылка из инструкции по первичной настройке: токен подставляется в форму
  if (h === 'setup' || h.startsWith('setup=')) return { name: 'setup', params: { token: h.startsWith('setup=') ? dec(h.slice(6)) : '' } };
  return { name: 'studio', params: {} };
}

const MOUNT = { login: mountLogin, setup: mountSetup, invite: mountInvite, studio: mountStudio, cabinet: mountCabinet, profile: mountProfile };
const TITLES = { login: 'Вход', setup: 'Настройка', invite: 'Приглашение', studio: 'Студия', cabinet: 'Кабинет', profile: 'Профиль' };

export function go(hash, { replace = false } = {}) {
  if (location.hash === hash) { route(); return; }
  if (replace) { history.replaceState(null, '', hash); route(); }
  else location.hash = hash;
}

const ctx = {
  go,
  async sessionStarted(r) {
    store.setupRequired = false;
    setCsrf(r.csrf);
    setUser(r.user);
  },
  async loggedIn(r, { boot = false, already = false } = {}) {
    if (!already) { store.setupRequired = false; setCsrf(r.csrf); setUser(r.user); }
    await loadAgents();
    const dest = intended && !/^#(login|setup|invite)/.test(intended) ? intended : '#studio';
    intended = null;
    if (boot && !reduced()) {
      Sound.play('boot');
      const done = bootSequence(store.user?.name);
      await new Promise((r) => setTimeout(r, 260)); // оверлей полностью закрыл экран
      quietNav = true;
      try { go(dest, { replace: true }); } finally { quietNav = false; }
      await done;
      return;
    }
    go(dest, { replace: true });
  },
  loggedOut() {
    closeOverlays();
    forgetSensitive();
    setUser(null);
    setCsrf(null);
    toast('Вы вышли из студии.', 'info');
    go('#login', { replace: true });
    // другие вкладки студии в этом браузере тоже закрывают окна и забывают скриншоты и маски
    try { localStorage.setItem('as-logout', String(Date.now())); } catch { /* приватный режим */ }
  },
};

window.addEventListener('storage', (e) => {
  if (e.key !== 'as-logout' || !store.user) return;
  closeOverlays();
  forgetSensitive();
  setUser(null);
  setCsrf(null);
  toast('Вы вышли из студии в другой вкладке.', 'info');
  go('#login', { replace: true });
});

async function loadAgents() {
  try {
    const r = await get('/api/agents');
    setAgents(r.agents || []);
  } catch (e) {
    setAgents([]);
    if (e.status !== 401) toast('Не удалось загрузить список агентов: ' + e.message, 'warn');
  }
}

async function route() {
  const { name, params } = parse(location.hash);
  const authed = !!store.user;
  // Охрана маршрутов
  if (store.setupRequired && name !== 'setup') return go('#setup', { replace: true });
  if (!store.setupRequired && name === 'setup' && authed) return go('#studio', { replace: true });
  if (!authed && !['login', 'setup', 'invite'].includes(name)) {
    intended = location.hash || '#studio';
    return go('#login', { replace: true });
  }
  if (authed && (name === 'login' || name === 'invite')) return go('#studio', { replace: true });
  if (name === 'cabinet' && store.user?.role !== 'admin') {
    toast('Кабинет доступен только администратору.', 'warn');
    return go('#studio', { replace: true });
  }
  document.title = `${TITLES[name] || 'Студия'} · Agent Studio v5`;
  document.body.dataset.view = name;
  // Тот же экран — обновляем параметры без перемонтирования
  if (current && current.name === name && current.view.update) {
    current.view.update(params);
    return;
  }
  const first = !current;
  const doSwap = () => {
    if (current && current.view.unmount) current.view.unmount();
    current = { name, view: MOUNT[name](root, params, ctx) };
  };
  if (first || !booted || quietNav) { doSwap(); booted = true; return; }
  Sound.play('nav');
  await swapView(doSwap);
  const h = root.querySelector('h1, [autofocus]');
  if (h && !root.contains(document.activeElement)) { h.setAttribute('tabindex', '-1'); h.focus({ preventScroll: true }); }
}

setUnauthorizedHandler(() => {
  if (!store.user && current && ['login', 'setup', 'invite'].includes(current.name)) return;
  const was = !!store.user;
  closeOverlays();
  forgetSensitive();
  setUser(null);
  setCsrf(null);
  if (was) toast('Сессия завершена — войдите снова.', 'warn');
  if (!/^#(login|setup|invite)/.test(location.hash)) intended = location.hash;
  go('#login', { replace: true });
});

// ── Переключатель тем и звука (статичная разметка в index.html) ─────────────
function syncSwitcher() {
  document.querySelectorAll('.sw-btn').forEach((b) => {
    const on = b.dataset.theme === store.theme;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  const s = document.getElementById('soundToggle');
  if (s) {
    s.textContent = Sound.on ? '🔊' : '🔇';
    s.classList.toggle('off', !Sound.on);
    s.setAttribute('aria-pressed', Sound.on ? 'true' : 'false');
    s.setAttribute('aria-label', Sound.on ? 'Звук включён — выключить' : 'Звук выключен — включить');
  }
}

let themeTarget = null; // тема, на которую запущен ещё не завершённый переход
document.querySelector('.switcher').addEventListener('click', (e) => {
  const b = e.target.closest('.sw-btn');
  if (b) {
    Sound.init();
    const t = b.dataset.theme;
    // store.theme меняется в колбэке перехода (асинхронно): сравниваем с темой, на которую переход уже
    // запущен, иначе быстрый «туда-обратно» теряет последний клик.
    if (t !== (themeTarget || store.theme)) {
      themeTarget = t;
      const apply = () => setTheme(themeTarget || t);
      if (document.startViewTransition && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
        document.documentElement.dataset.vtDir = 'theme';
        const vt = document.startViewTransition(apply);
        vt.ready.catch(() => {}); // пропущенный переход (быстрое переключение) — не ошибка
        vt.finished.catch(() => {}).then(() => { if (themeTarget === t) themeTarget = null; });
      } else { apply(); themeTarget = null; }
      Sound.play('switch');
    }
    return;
  }
  if (e.target.closest('#soundToggle')) {
    Sound.setOn(!Sound.on);
    syncSwitcher();
  }
});
subscribe((w) => { if (w === 'theme') syncSwitcher(); });

// Подписи кнопок тем — из THEMES (как в v4)
document.querySelectorAll('.sw-btn').forEach((b) => {
  const th = THEMES[b.dataset.theme];
  if (th) b.title = th.label;
});

// ── Старт ────────────────────────────────────────────────────────────────────
async function start() {
  purgeMaskTables(); // просроченные (старше 14 дней) таблицы масок
  document.body.dataset.theme = store.theme;
  syncSwitcher();
  Sound.unlockOnGesture();
  let st = null;
  try {
    st = await get('/api/auth/state', { auth: false });
  } catch (e) {
    root.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'auth';
    const card = document.createElement('div');
    card.className = 'auth-card';
    const h = document.createElement('h1');
    h.className = 'auth-h';
    h.textContent = 'Сервер недоступен';
    const p = document.createElement('p');
    p.className = 'auth-p';
    p.textContent = e.message || 'Не удалось связаться с сервером.';
    const b = document.createElement('button');
    b.className = 'btn primary wide';
    b.type = 'button';
    b.textContent = 'Повторить';
    b.addEventListener('click', () => start());
    card.append(h, p, b);
    box.append(card);
    root.append(box);
    return;
  }
  store.setupRequired = !!st.setupRequired;
  store.telegramBot = st.telegramBot || null;
  store.rpId = st.rpId || null;
  if (st.csrf) setCsrf(st.csrf);
  if (st.user) {
    setUser(st.user);
    await loadAgents();
  }
  window.addEventListener('hashchange', route);
  await route();
}

// CSRF мог устареть после долгого простоя вкладки — обновим при возвращении
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && store.user) refreshCsrf();
});

initPwa();
start();
