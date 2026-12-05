// Анимации: переходы экранов (View Transitions API / CSS fallback), пульсы, pop, плавные числа, «загрузка систем».
import { store } from './state.js';
import { html, setHtml } from './util.js';

const mq = matchMedia('(prefers-reduced-motion: reduce)');
export const reduced = () => mq.matches;

/** Смена экрана. update() синхронно меняет DOM. */
export async function swapView(update, { dir = 'fwd' } = {}) {
  const root = document.getElementById('root');
  if (reduced()) { update(); return; }
  if (document.startViewTransition) {
    document.documentElement.dataset.vtDir = dir;
    try {
      const vt = document.startViewTransition(() => update());
      // Переход пропускается, если следующий начался раньше (быстрая навигация): ready отклоняется
      // с AbortError — это не ошибка, иначе в консоли «Uncaught (in promise) Transition was skipped».
      vt.ready.catch(() => {});
      await vt.finished.catch(() => {});
    } catch {
      update();
    }
    return;
  }
  // CSS-фолбэк: fade/slide 240 мс
  update();
  root.classList.remove('view-enter');
  void root.offsetWidth;
  root.classList.add('view-enter');
  setTimeout(() => root.classList.remove('view-enter'), 300);
}

/** Однократный класс-эффект (пульс, pop, flash) с автоснятием. */
export function fx(el, cls, color) {
  if (!el || reduced()) return;
  if (color) el.style.setProperty('--fx-c', color);
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
  const off = () => { el.classList.remove(cls); el.removeEventListener('animationend', off); };
  el.addEventListener('animationend', off);
  setTimeout(off, 1400);
}

/** Каскадное появление дочерних элементов: задаёт --i. */
export function stagger(container, sel = ':scope > *') {
  if (!container) return;
  container.querySelectorAll(sel).forEach((el, i) => el.style.setProperty('--i', String(i)));
}

/** Плавное изменение числа в элементе. */
export function tweenNumber(el, to, format, dur = 420) {
  if (!el) return;
  const from = Number(el.dataset.v || 0);
  el.dataset.v = String(to);
  if (reduced() || from === to) { el.textContent = format(to); return; }
  const t0 = performance.now();
  const step = (t) => {
    const k = Math.min(1, (t - t0) / dur);
    const e = 1 - Math.pow(1 - k, 3);
    el.textContent = format(from + (to - from) * e);
    if (k < 1 && el.dataset.v === String(to)) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/** «Загрузка систем» после входа — в характере темы. Возвращает Promise по завершении. */
export function bootSequence(name) {
  if (reduced()) return Promise.resolve();
  const th = store.theme;
  const ov = document.createElement('div');
  ov.className = 'boot boot-' + th;
  ov.setAttribute('aria-hidden', 'true');
  const label = th === 'ironman' ? 'SYSTEMS ONLINE' : th === 'starwars' ? 'ПРЫЖОК В ГИПЕРПРОСТРАНСТВО' : 'Рабочее пространство';
  const sub = th === 'office' ? (name ? `Добро пожаловать, ${name}` : 'Загрузка…') : (name ? `Добро пожаловать, ${name}` : 'Инициализация');
  setHtml(ov, html`<div class="boot-fx">${th === 'starwars' ? html`${Array.from({ length: 28 }, (_, i) => html`<i style="--a:${(i * 360) / 28}deg;--d:${(i % 5) * 40}ms"></i>`)}` : ''}${th === 'ironman' ? html`<span class="b-ring r1"></span><span class="b-ring r2"></span><span class="b-ring r3"></span><span class="b-scan"></span>` : ''}</div>
    <div class="boot-t"><b>${label}</b><small>${sub}</small></div>`);
  document.body.appendChild(ov);
  const dur = th === 'office' ? 650 : 1150;
  return new Promise((res) => {
    setTimeout(() => { ov.classList.add('out'); }, dur - 260);
    setTimeout(() => { ov.remove(); res(); }, dur);
  });
}
