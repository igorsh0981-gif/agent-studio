// Установка веб-студии как приложения (PWA): Android/Chrome — системный диалог,
// iPhone/iPad — подсказка «Поделиться → На экран «Домой»», остальные — пункт меню браузера.
let deferred = null;
const listeners = new Set();
const notify = () => { for (const fn of listeners) { try { fn(); } catch { /* ignore */ } } };

export function initPwa() {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // показываем диалог по кнопке в профиле, а не сразу
    deferred = e;
    notify();
  });
  window.addEventListener('appinstalled', () => { deferred = null; notify(); });
}

/** @returns {'installed'|'prompt'|'ios'|'manual'} */
export function installState() {
  const standalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
  if (standalone) return 'installed';
  if (deferred) return 'prompt';
  if (/iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'ios';
  return 'manual';
}

export async function promptInstall() {
  if (!deferred) return false;
  const e = deferred;
  deferred = null;
  e.prompt();
  let accepted = false;
  try { accepted = (await e.userChoice).outcome === 'accepted'; } catch { /* ignore */ }
  notify();
  return accepted;
}

export function onPwaChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
