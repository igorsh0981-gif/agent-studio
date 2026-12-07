/* Agent Studio v5 — Telegram Mini App.
 *
 * Безопасность:
 *  - никакого innerHTML: весь DOM строится через createElement/textContent (данные сервера и LLM не исполняются);
 *  - текст задачи маскируется (window.Mask из /shared/mask.js) до отправки; таблица «метка → значение»
 *    хранится только в localStorage этого устройства под ключом mask:<runId>. Telegram CloudStorage для неё
 *    НЕ используется — иначе персональные данные ушли бы на серверы Telegram;
 *  - HTML-прототипы в Mini App не открываются — только ссылкой на веб-версию.
 */
(() => {
  'use strict';

  const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
  const ACCENT = '#2f6fed';

  const AGENT_FALLBACK = {
    jarvis: ['JARVIS', 'JV', '#2f6fed'],
    ba: ['Бизнес-аналитик', 'BA', '#0e7c6f'],
    sa: ['Системный аналитик', 'SA', '#6a4ae0'],
    arch: ['Архитектор', 'ARCH', '#46546f'],
    dev: ['Разработчик', 'DEV', '#9a5a0a'],
    ui: ['UI/UX-дизайнер', 'UI', '#0b6f91'],
    qa: ['Тестировщик', 'QA', '#b8335f'],
    cr: ['Ревьюер кода', 'CR', '#3d4452'],
    doc: ['Документалист', 'DOC', '#5f6b7d'],
  };

  const DEPTHS = [['quick', 'Быстрый'], ['standard', 'Стандарт'], ['full', 'Полный']];
  const DEPTH_LABEL = { quick: 'Быстрый', standard: 'Стандарт', full: 'Полный' };
  const DEPTH_HINT = {
    quick: 'Быстрый: короткие артефакты, минимум кругов проверки — дешевле всего.',
    standard: 'Стандарт: полный набор артефактов с проверкой JARVIS.',
    full: 'Полный: максимально подробно, больше кругов проверки — дороже и дольше.',
  };

  const RUN_STATUS = {
    planning: { icon: '◌', text: 'Составляется план', tone: 'info' },
    awaiting_approval: { icon: '◆', text: 'План ждёт утверждения', tone: 'warn' },
    running: { icon: '◷', text: 'Выполняется', tone: 'info' },
    done: { icon: '✓', text: 'Готово', tone: 'ok' },
    failed: { icon: '✕', text: 'Ошибка', tone: 'bad' },
    stopped: { icon: '■', text: 'Остановлен', tone: 'muted' },
    rejected: { icon: '⊘', text: 'План отклонён', tone: 'muted' },
  };
  const STEP_STATUS = {
    pending: { icon: '◌', text: 'Ожидает' },
    running: { icon: '◷', text: 'Выполняется' },
    review: { icon: '◎', text: 'Проверка JARVIS' },
    rework: { icon: '↺', text: 'Доработка' },
    accepted: { icon: '✓', text: 'Принят' },
    failed: { icon: '✕', text: 'Ошибка' },
    skipped: { icon: '–', text: 'Пропущен' },
  };

  const S = {
    user: null,
    csrf: null,
    agents: new Map(),
    runs: null,
    draft: { text: '', mode: 'auto', depth: 'standard', agents: new Set() },
    cleanup: [],
    authPromise: null,
  };
  for (const [id, [name, short, color]] of Object.entries(AGENT_FALLBACK)) S.agents.set(id, { id, name, short, color });

  // ───────────────────────── утилиты ─────────────────────────

  const ver = (v) => !!(tg && typeof tg.isVersionAtLeast === 'function' && tg.isVersionAtLeast(v));
  const enc = encodeURIComponent;
  const reducedMotion = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  let uidN = 0;
  const uid = (p) => `${p}-${++uidN}`;

  /** Безопасная сборка DOM: текст — только через textNode, стили — через CSSOM (CSP разрешает). */
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    if (props) {
      for (const key of Object.keys(props)) {
        const v = props[key];
        if (v == null || v === false) continue;
        if (key === 'class') el.className = v;
        else if (key === 'on') { for (const ev of Object.keys(v)) el.addEventListener(ev, v[ev]); }
        else if (key === 'style') { for (const p of Object.keys(v)) el.style.setProperty(p, v[p]); }
        else if (key === 'value' || key === 'checked' || key === 'disabled' || key === 'hidden') el[key] = v;
        else el.setAttribute(key, v === true ? '' : String(v));
      }
    }
    addKids(el, kids);
    return el;
  }
  /** Заменить содержимое элемента; null/false/'' пропускаются (DOM превратил бы их в текст «null»). */
  function fill(el, ...kids) {
    el.replaceChildren();
    addKids(el, kids);
    return el;
  }
  function addKids(el, kids) {
    for (const k of kids) {
      if (k == null || k === false || k === '') continue;
      if (Array.isArray(k)) addKids(el, k);
      else el.appendChild(k instanceof Node ? k : document.createTextNode(String(k)));
    }
  }

  function plural(n, one, few, many) {
    const n10 = n % 10;
    const n100 = n % 100;
    if (n10 === 1 && n100 !== 11) return one;
    if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return few;
    return many;
  }
  const money = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0).toFixed(2).replace('.', ',');
  const estimateText = (e) => (e && e.lowUsd != null && e.highUsd != null ? `$${money(e.lowUsd)}–${money(e.highUsd)}` : null);

  function when(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const now = new Date();
    const time = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    if (d.toDateString() === now.toDateString()) return `сегодня в ${time}`;
    const y = new Date(now);
    y.setDate(now.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return `вчера в ${time}`;
    return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
  }

  function depList(ids, pos) {
    const nums = (ids || []).map((id) => pos.get(id)).filter(Boolean);
    if (!nums.length) return '';
    return nums.length === 1 ? String(nums[0]) : `${nums.slice(0, -1).join(', ')} и ${nums[nums.length - 1]}`;
  }

  function agentInfo(id) {
    const a = S.agents.get(id) || {};
    const fb = AGENT_FALLBACK[id] || [];
    const rawShort = typeof a.short === 'string' && a.short.trim() ? a.short.trim() : fb[1];
    const short = rawShort && rawShort.length <= 5 ? rawShort : String(id || '?').toUpperCase().slice(0, 4);
    const color = /^#[0-9a-f]{3,8}$/i.test(a.color || '') ? a.color : (fb[2] || '#5f6b7d');
    return { id, name: a.name || fb[0] || short, short, color };
  }

  function mono(agentId, small) {
    const a = agentInfo(agentId);
    return h('span', { class: small ? 'mono mono--sm' : 'mono', 'aria-hidden': 'true', style: { 'background-color': a.color } }, a.short);
  }

  function badge(map, status) {
    const s = map[status] || { icon: '•', text: String(status || '—'), tone: 'muted' };
    return h('span', { class: `badge badge--${s.tone || 'muted'}` },
      h('span', { class: 'badge__icon', 'aria-hidden': 'true' }, s.icon), s.text);
  }

  const isOwner = (run) => !run || !run.owner || !S.user || run.owner.id === S.user.id;

  // ───────────────────────── маскирование ─────────────────────────

  const maskLib = () => (window.Mask && typeof window.Mask.mask === 'function' && typeof window.Mask.newState === 'function' ? window.Mask : null);

  // Таблица масок хранит реальные значения — не дольше 14 дней (как в веб-версии, public/js/masking.js)
  const MASK_TTL_MS = 14 * 24 * 3600 * 1000;
  function loadMask(key) {
    try {
      const raw = localStorage.getItem(`mask:${key}`);
      const st = raw ? JSON.parse(raw) : null;
      // без даты или владельца (прежняя версия), просроченная или чужая — не применяем и удаляем
      const me = S.user && S.user.id;
      if (st && (!st.ts || !st.owner || Date.now() - st.ts > MASK_TTL_MS)) { localStorage.removeItem(`mask:${key}`); return null; }
      return st && st.owner === me ? st : null;
    } catch (_) { return null; }
  }
  function saveMask(key, state) {
    try {
      if (state && typeof state === 'object' && !state.ts) state.ts = Date.now();
      if (state && typeof state === 'object' && !state.owner && S.user) state.owner = S.user.id;
      localStorage.setItem(`mask:${key}`, JSON.stringify(state));
    } catch (_) { /* хранилище недоступно */ }
  }
  function removeMask(key) {
    try { localStorage.removeItem(`mask:${key}`); } catch (_) { /* ignore */ }
  }
  const cloneState = (st) => { try { return JSON.parse(JSON.stringify(st)); } catch (_) { return null; } };

  /** Подставить реальные значения, если состояние маски этого прогона есть на устройстве. */
  function unmaskFor(runId, text) {
    if (text == null) return '';
    const s = String(text);
    const lib = maskLib();
    if (!lib || typeof lib.unmask !== 'function') return s;
    const st = loadMask(runId);
    if (!st) return s;
    try { return String(lib.unmask(s, st)); } catch (_) { return s; }
  }

  function foundItems(found) {
    if (!found) return [];
    if (Array.isArray(found)) return found;
    if (typeof found === 'object') return Object.keys(found).map((k) => ({ token: k, value: found[k] }));
    return [];
  }
  function describeFound(item) {
    if (typeof item === 'string') return { token: item, value: '', type: '' };
    if (!item || typeof item !== 'object') return { token: '', value: '', type: '' };
    const pick = (...keys) => { for (const k of keys) if (item[k] != null && item[k] !== '') return String(item[k]); return ''; };
    return {
      token: pick('token', 'placeholder', 'tag', 'replacement'),
      value: pick('value', 'original', 'raw', 'match', 'text'),
      type: pick('label', 'typeLabel', 'type', 'kind'),
    };
  }
  function summaryText(found, count) {
    const lib = maskLib();
    let s = null;
    try { s = lib && typeof lib.summarize === 'function' ? lib.summarize(found) : null; } catch (_) { s = null; }
    if (s && typeof s === 'object' && typeof s.text === 'string') s = s.text;
    if (typeof s === 'string' && s.trim()) return /^(скрыт|замаск|будет)/i.test(s.trim()) ? s.trim() : `Будет скрыто: ${s.trim()}`;
    return `Будет скрыто: ${count} ${plural(count, 'значение', 'значения', 'значений')}`;
  }

  /** Чип с итогом маскирования; по нажатию раскрывает список «метка ← значение». */
  function maskChip() {
    const label = h('span', null);
    const chev = h('span', { class: 'maskchip__chev', 'aria-hidden': 'true' }, '▾');
    const listId = uid('masklist');
    const btn = h('button', { type: 'button', class: 'maskchip', 'aria-expanded': 'false', 'aria-controls': listId, hidden: true },
      h('span', { 'aria-hidden': 'true' }, '◈'), label, chev);
    const list = h('ul', { class: 'masklist', id: listId, hidden: true });
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      const open = list.hidden;
      list.hidden = !open;
      btn.setAttribute('aria-expanded', String(open));
      haptic.select();
    });
    const setLabel = (t) => { if (label.textContent !== t) label.textContent = t; };
    const collapse = () => { list.hidden = true; btn.setAttribute('aria-expanded', 'false'); };
    return {
      el: h('div', { class: 'maskbox', 'aria-live': 'polite' }, btn, list),
      clear() { btn.hidden = true; collapse(); },
      error(msg) {
        btn.hidden = false; btn.disabled = true; btn.className = 'maskchip maskchip--error'; chev.hidden = true;
        setLabel(msg); collapse();
      },
      show(found) {
        const items = foundItems(found).map(describeFound).filter((x) => x.token || x.value);
        btn.hidden = false;
        if (!items.length) {
          btn.disabled = true; btn.className = 'maskchip'; chev.hidden = true;
          setLabel('Персональные данные не найдены'); collapse();
          return;
        }
        btn.disabled = false; btn.className = 'maskchip maskchip--found'; chev.hidden = false;
        setLabel(summaryText(found, items.length));
        fill(list, ...items.map((it) => h('li', null,
          it.token ? h('span', { class: 'masklist__token' }, it.token) : null,
          it.value ? ` ← ${it.value}` : '',
          it.type && !it.token ? ` (${it.type})` : '')));
      },
    };
  }

  // ───────────────────────── Telegram: кнопки, отклик, диалоги ─────────────────────────

  const haptic = {
    tap(style = 'light') { try { if (ver('6.1')) tg.HapticFeedback.impactOccurred(style); } catch (_) { /* нет поддержки */ } },
    select() { try { if (ver('6.1')) tg.HapticFeedback.selectionChanged(); } catch (_) { /* нет поддержки */ } },
    note(type) { try { if (ver('6.1')) tg.HapticFeedback.notificationOccurred(type); } catch (_) { /* нет поддержки */ } },
  };

  const hasNativeMain = () => !!(tg && tg.MainButton && ver('6.0'));
  const hasNativeBack = () => !!(tg && tg.BackButton && ver('6.1'));
  let mainHandler = null;
  let mainBusy = false;
  let backHandler = null;

  function initButtons() {
    if (hasNativeMain()) tg.MainButton.onClick(() => { if (mainHandler && !mainBusy) mainHandler(); });
    if (hasNativeBack()) tg.BackButton.onClick(() => { if (backHandler) { haptic.tap(); backHandler(); } });
  }

  /** Главная кнопка: нативная MainButton Telegram, а в старых клиентах — кнопка внизу страницы. */
  function setMain(opts) {
    mainHandler = opts ? opts.onClick : null;
    if (hasNativeMain()) {
      const mb = tg.MainButton;
      if (!opts) { try { mb.hideProgress(); mb.hide(); } catch (_) { /* ignore */ } return; }
      mb.setParams({ text: opts.text, color: ACCENT, text_color: '#ffffff', is_active: true, is_visible: true });
      return;
    }
    const footer = document.getElementById('footer');
    footer.replaceChildren();
    footer.hidden = !opts;
    if (opts) {
      footer.append(h('button', {
        type: 'button', class: 'btn btn--primary btn--block',
        on: { click: () => { if (mainHandler && !mainBusy) mainHandler(); } },
      }, opts.text));
    }
  }
  function setMainBusy(on) {
    mainBusy = on;
    if (hasNativeMain()) {
      try { if (on) tg.MainButton.showProgress(false); else tg.MainButton.hideProgress(); } catch (_) { /* ignore */ }
      return;
    }
    const b = document.querySelector('#footer button');
    if (b) b.disabled = on;
  }

  function setBack(fn) {
    backHandler = fn;
    if (hasNativeBack()) { if (fn) tg.BackButton.show(); else tg.BackButton.hide(); }
  }
  /** Ссылка «назад» на странице — только если у клиента нет кнопки «Назад» Telegram. */
  function backLink(label, fn) {
    if (hasNativeBack()) return null;
    return h('button', { type: 'button', class: 'btn btn--link back-link', on: { click: fn } }, `← ${label}`);
  }

  function confirmDialog(message) {
    const text = String(message).slice(0, 250);
    return new Promise((resolve) => {
      if (ver('6.2') && typeof tg.showConfirm === 'function') {
        try { tg.showConfirm(text, (ok) => resolve(!!ok)); return; } catch (_) { /* старый клиент */ }
      }
      resolve(window.confirm(text));
    });
  }

  function openExternal(url) {
    haptic.tap();
    if (tg && typeof tg.openLink === 'function') {
      try { tg.openLink(url); return; } catch (_) { /* ниже — запасной путь */ }
    }
    window.open(url, '_blank', 'noopener');
  }
  const webUrl = (hash) => `${location.origin}/${hash ? `#${hash}` : ''}`;

  let toastTimer = null;
  function toast(text, kind) {
    const el = document.getElementById('toast');
    el.textContent = text;
    el.className = `toast toast--show${kind === 'error' ? ' toast--error' : ''}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = 'toast'; }, kind === 'error' ? 5000 : 3200);
  }

  const withTimeout = (promise, ms, fallback) => Promise.race([promise, new Promise((r) => setTimeout(() => r(fallback), ms))]);

  // ───────────────────────── API ─────────────────────────

  class ApiError extends Error {
    constructor(status, code, message) { super(message); this.status = status; this.code = code; }
  }
  const DEFAULT_ERR = {
    0: 'Нет связи с сервером. Проверьте интернет и попробуйте ещё раз.',
    401: 'Сессия истекла: закройте и снова откройте мини-приложение.',
    403: 'Недостаточно прав для этого действия.',
    404: 'Не найдено: возможно, задачу удалили.',
    429: 'Слишком много запросов, подождите немного.',
    500: 'Ошибка на сервере, попробуйте позже.',
  };

  async function request(method, path, body) {
    const headers = { Accept: 'application/json' };
    const init = { method, headers, credentials: 'same-origin', cache: 'no-store' };
    if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    if (method !== 'GET' && S.csrf) headers['X-CSRF-Token'] = S.csrf;
    let res;
    try { res = await fetch(path, init); } catch (_) { throw new ApiError(0, 'network', DEFAULT_ERR[0]); }
    let data = null;
    try { data = await res.json(); } catch (_) { data = null; }
    if (res.ok) return data || {};
    const err = data && data.error ? data.error : {};
    throw new ApiError(res.status, err.code || 'internal', err.message || DEFAULT_ERR[res.status] || DEFAULT_ERR[500]);
  }

  /** Запрос с одной попыткой перезайти по initData, если сессия истекла. */
  async function api(method, path, body) {
    try {
      return await request(method, path, body);
    } catch (e) {
      if (e.status === 401 || (e.status === 403 && e.code === 'csrf')) {
        if (await reauth()) return request(method, path, body);
        forgetShots(); // сессию не вернуть: исходный скриншот в редакторе и прикреплённые не остаются
        throw new ApiError(401, 'unauthorized', DEFAULT_ERR[401]);
      }
      throw e;
    }
  }

  async function authenticate() {
    const data = await request('POST', '/api/tg/auth', { initData: tg.initData });
    S.user = data.user || null;
    S.csrf = data.csrf || null;
  }
  function reauth() {
    if (!S.authPromise) {
      S.authPromise = authenticate().then(() => true, () => false).finally(() => { S.authPromise = null; });
    }
    return S.authPromise;
  }

  async function loadAgents() {
    try {
      const data = await withTimeout(api('GET', '/api/agents'), 5000, null);
      const list = data && Array.isArray(data.agents) ? data.agents : [];
      if (list.length) {
        const next = new Map();
        for (const a of list) if (a && a.id) next.set(a.id, a);
        S.agents = next;
      }
    } catch (_) { /* остаются встроенные цвета и имена */ }
  }

  function errorText(e) {
    if (!e) return 'Что-то пошло не так, попробуйте ещё раз.';
    const msg = String(e.message || '').trim();
    const dot = (s) => (/[.!?…]$/.test(s) ? s : `${s}.`);
    if (e.code === 'budget_exceeded') {
      return `${dot(msg || 'Оценка плана превышает остаток месячного бюджета')} Уберите часть шагов в веб-версии или попросите администратора увеличить бюджет.`;
    }
    if (e.code === 'stepup_required') return 'Нужно дополнительное подтверждение: откройте этот план в веб-версии студии.';
    return msg || 'Что-то пошло не так, попробуйте ещё раз.';
  }

  function errorPanel(e, retry) {
    return h('div', { class: 'panel panel--error', role: 'alert' },
      h('span', { class: 'panel__title' }, 'Не получилось загрузить'),
      h('span', null, errorText(e)),
      retry ? h('button', { type: 'button', class: 'btn', on: { click: () => { haptic.tap(); retry(); } } }, 'Повторить') : null);
  }

  // ───────────────────────── навигация ─────────────────────────

  function parseRoute() {
    const p = new URLSearchParams(location.hash.replace(/^#/, ''));
    const run = p.get('run');
    const art = p.get('art');
    if (run && art) return { name: 'artifact', runId: run, artId: art };
    if (run) return { name: 'run', runId: run, files: p.has('files') };
    if (p.has('new')) return { name: 'new' };
    if (p.has('settings')) return { name: 'settings' };
    return { name: 'tasks' };
  }
  function routeHash(r) {
    if (r.name === 'artifact') return `run=${enc(r.runId)}&art=${enc(r.artId)}`;
    if (r.name === 'run') return `run=${enc(r.runId)}${r.files ? '&files' : ''}`;
    if (r.name === 'new') return 'new';
    if (r.name === 'settings') return 'settings';
    return 'tasks';
  }

  function runCleanup() {
    const fns = S.cleanup.splice(0);
    for (const fn of fns) { try { fn(); } catch (_) { /* ignore */ } }
  }
  const onLeave = (fn) => { S.cleanup.push(fn); };

  function mount(screen, dir) {
    screen.classList.add('screen');
    if (dir && !reducedMotion()) screen.classList.add(`enter-${dir}`);
    document.getElementById('view').replaceChildren(screen);
    window.scrollTo(0, 0);
    const heading = screen.querySelector('h1');
    if (heading) {
      heading.tabIndex = -1;
      try { heading.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
    }
  }

  function render(dir = 'fade') {
    runCleanup();
    setMain(null);
    const r = parseRoute();
    let screen;
    if (r.name === 'new') screen = screenNew();
    else if (r.name === 'run') screen = screenRun(r);
    else if (r.name === 'artifact') screen = screenArtifact(r);
    else if (r.name === 'settings') screen = screenSettings();
    else screen = screenTasks();
    mount(screen, dir);
  }

  function go(hash, dir = 'fwd') {
    history.replaceState(null, '', `#${hash}`);
    render(dir);
  }

  // ───────────────────────── экран: блокировки ─────────────────────────

  /** Сессия закончилась: редактор закрыт, прикреплённые скриншоты забыты (и с экрана тоже). */
  function forgetShots() {
    if (window.Shots) window.Shots.closeAll();
    const list = (S.draft && S.draft.shots) || [];
    list.forEach((sh) => URL.revokeObjectURL(sh.url));
    if (S.draft) S.draft.shots = [];
    document.querySelectorAll('.shots-thumbs').forEach((n) => n.replaceChildren());
  }

  function screenBlocked(kind, message) {
    forgetShots();
    runCleanup();
    setMain(null);
    setBack(null);
    const s = h('section', { class: 'screen--center' });
    if (kind === 'outside') {
      s.append(
        h('h1', null, 'Откройте через бота'),
        h('p', { class: 'hint' }, 'Мини-приложение Agent Studio работает внутри Telegram: откройте чат с ботом студии и нажмите кнопку «Студия» внизу.'),
        h('a', { class: 'btn', href: '/' }, 'Открыть веб-версию'),
      );
    } else if (kind === 'not_linked') {
      const linkProblem = !message || /привяз/i.test(message);
      s.append(h('h1', null, linkProblem ? 'Привяжите Telegram' : 'Вход недоступен'));
      if (linkProblem) {
        s.append(
          h('p', { class: 'hint' }, 'Этот Telegram-аккаунт ещё не связан с учётной записью Agent Studio.'),
          h('ol', { class: 'steps-howto' },
            h('li', null, 'Откройте Agent Studio в браузере и войдите.'),
            h('li', null, 'Профиль → «Привязать Telegram».'),
            h('li', null, 'Перейдите по ссылке — бот подтвердит привязку. Затем вернитесь сюда.')),
        );
      } else {
        s.append(h('p', { class: 'hint' }, message));
      }
      s.append(
        h('button', { type: 'button', class: 'btn', on: { click: () => openExternal(webUrl()) } }, 'Открыть веб-версию'),
        h('button', { type: 'button', class: 'btn btn--link', on: { click: () => { haptic.tap(); start(); } } }, 'Проверить снова'),
      );
    } else if (kind === 'expired') {
      s.append(
        h('h1', null, 'Сессия устарела'),
        h('p', { class: 'hint' }, message || DEFAULT_ERR[401]),
        h('button', { type: 'button', class: 'btn', on: { click: () => { try { tg.close(); } catch (_) { /* ignore */ } } } }, 'Закрыть'),
      );
    } else {
      s.append(
        h('h1', null, 'Не удалось открыть студию'),
        h('p', { class: 'hint' }, message || DEFAULT_ERR[500]),
        h('button', { type: 'button', class: 'btn', on: { click: () => { haptic.tap(); start(); } } }, 'Повторить'),
      );
    }
    mount(s, 'fade');
  }

  // ───────────────────────── экран: задачи ─────────────────────────

  function runCard(r) {
    const title = unmaskFor(r.id, r.title) || 'Без названия';
    const open = () => { haptic.tap(); go(routeHash({ name: 'run', runId: r.id, files: r.status === 'done' })); };
    const st = RUN_STATUS[r.status] || { icon: '•', text: r.status };
    if (r.status === 'awaiting_approval') {
      const est = estimateText(r.estimate);
      return h('button', { type: 'button', class: 'card card--attention', on: { click: open } },
        h('span', { class: 'card__title' }, title),
        badge(RUN_STATUS, r.status),
        est ? h('span', { class: 'card__meta' }, `Оценка ${est}`) : null,
        h('span', { class: 'card__action' }, 'Открыть план'));
    }
    if (r.status === 'planning' || r.status === 'running') {
      return h('button', { type: 'button', class: 'card', on: { click: open } },
        h('span', { class: 'card__title' }, title),
        h('span', { class: 'status-line status-line--info' },
          h('span', { 'aria-hidden': 'true' }, `${st.icon} `), st.text,
          r.status === 'running' && Number(r.costUsd) > 0 ? ` · потрачено $${money(r.costUsd)}` : ''));
    }
    const meta = [when(r.finishedAt || r.updatedAt), Number(r.costUsd) > 0 ? `$${money(r.costUsd)}` : null].filter(Boolean).join(' · ');
    return h('button', { type: 'button', class: 'card', on: { click: open } },
      h('span', { class: 'card__row' },
        h('span', { class: 'card__grow' },
          h('span', { class: 'card__title' }, title),
          h('span', { class: 'card__meta' }, h('span', { 'aria-hidden': 'true' }, `${st.icon} `), st.text, meta ? ` · ${meta}` : '')),
        r.status === 'done' ? h('span', { class: 'card__action' }, 'Файлы') : null));
  }

  function tasksContent(runs, canCreate) {
    const groups = [
      ['Нужно ваше решение', runs.filter((r) => r.status === 'awaiting_approval')],
      ['В работе', runs.filter((r) => r.status === 'planning' || r.status === 'running')],
      ['Готово', runs.filter((r) => r.status === 'done')],
      ['Остановлены и отклонены', runs.filter((r) => ['failed', 'stopped', 'rejected'].includes(r.status))],
    ];
    const out = [];
    if (!runs.length) {
      out.push(h('div', { class: 'empty' },
        h('p', null, 'Задач пока нет.'),
        h('p', { class: 'hint' }, canCreate
          ? 'Нажмите «Новая задача», чтобы поставить первую.'
          : 'Роль «Наблюдатель» не создаёт задачи. Командные задачи доступны в веб-версии.')));
    }
    for (const [title, items] of groups) {
      if (!items.length) continue;
      const id = uid('group');
      out.push(h('h2', { class: 'section-title', id }, title));
      out.push(h('div', { class: 'cards', role: 'group', 'aria-labelledby': id }, items.map(runCard)));
    }
    out.push(h('p', { class: 'hint' }, 'Бот пришлёт сообщение, когда план будет готов к утверждению или прогон завершится. «Файлы» отправляют артефакты в этот чат.'));
    return out;
  }

  function screenTasks() {
    setBack(null);
    const canCreate = !!S.user && S.user.role !== 'viewer';
    const list = h('div', { class: 'tasks', 'aria-busy': 'true' });
    const s = h('section', null,
      h('header', { class: 'appbar' },
        h('span', { class: 'appbar__mark', 'aria-hidden': 'true' }, '▦'),
        h('span', { class: 'appbar__text' },
          h('h1', { class: 'appbar__title' }, 'Agent Studio'),
          h('span', { class: 'appbar__sub' }, S.user ? S.user.name : '')),
        h('button', { type: 'button', class: 'appbar__btn', 'aria-label': 'Настройки', on: { click: () => { haptic.tap(); go('settings'); } } },
          gearIcon())),
      list);
    if (canCreate) setMain({ text: 'Новая задача', onClick: () => { haptic.tap('medium'); go('new'); } });

    const draw = () => { fill(list, ...tasksContent(S.runs, canCreate)); list.setAttribute('aria-busy', 'false'); };
    if (S.runs) draw();
    else list.append(h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' }));

    let alive = true;
    const load = async () => {
      try {
        const data = await api('GET', '/api/runs?scope=mine');
        if (!alive) return;
        S.runs = Array.isArray(data.runs) ? data.runs : [];
        draw();
      } catch (e) {
        if (!alive) return;
        if (!S.runs) fill(list, errorPanel(e, load));
        else toast(errorText(e), 'error');
      }
    };
    load();
    const timer = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 20000);
    const onVisible = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', onVisible);
    onLeave(() => { alive = false; clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); });
    return s;
  }

  // ───────────────────────── экран: настройки ─────────────────────────

  function gearIcon() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '22');
    svg.setAttribute('height', '22');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', 'M12 8.6a3.4 3.4 0 1 0 0 6.8 3.4 3.4 0 0 0 0-6.8Zm8.2 4.6-1.9-.6.1-1.2-.1-1.2 1.9-.6-1.6-3.3-1.8.9a6.6 6.6 0 0 0-2-1.2L14.4 3h-3.6l-.4 1.9a6.6 6.6 0 0 0-2 1.2l-1.8-.9L5 8.5l1.9.6-.1 1.2.1 1.2-1.9.6 1.6 3.3 1.8-.9a6.6 6.6 0 0 0 2 1.2l.4 1.9h3.6l.4-1.9a6.6 6.6 0 0 0 2-1.2l1.8.9Z');
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.6');
    path.setAttribute('stroke-linejoin', 'round');
    svg.append(path);
    return svg;
  }

  // «Добавить на главный экран» — Telegram сам создаёт ярлык Mini App (Bot API 8.0+).
  function homeScreenPanel() {
    const status = h('p', { class: 'muted' }, '');
    const btn = h('button', { type: 'button', class: 'btn btn--primary btn--block' }, 'Добавить на главный экран');
    const panel = h('div', { class: 'panel' },
      h('span', { class: 'panel__title' }, 'Иконка на телефоне'),
      h('span', null, 'Студия откроется с рабочего стола в одно касание, как обычное приложение.'),
      btn, status);
    const supported = !!(tg && typeof tg.addToHomeScreen === 'function' && ver('8.0'));
    const setState = (st) => {
      if (st === 'added') {
        btn.disabled = true;
        btn.textContent = 'Уже на главном экране';
        status.textContent = '';
      } else if (st === 'unsupported') {
        btn.disabled = true;
        status.textContent = 'Это приложение Telegram не умеет добавлять иконки на экран. Обновите Telegram или используйте его на телефоне.';
      } else {
        btn.disabled = false;
        btn.textContent = 'Добавить на главный экран';
      }
    };
    if (!supported) { setState('unsupported'); return panel; }
    try { tg.checkHomeScreenStatus((st) => setState(st)); } catch (_) { /* статус неизвестен — кнопка активна */ }
    btn.addEventListener('click', () => {
      haptic.tap('medium');
      try { tg.addToHomeScreen(); } catch (_) { toast('Не получилось открыть окно добавления', 'error'); }
    });
    const onAdded = () => { haptic.note('success'); setState('added'); toast('Готово: иконка студии на главном экране', 'ok'); };
    try { tg.onEvent('homeScreenAdded', onAdded); onLeave(() => { try { tg.offEvent('homeScreenAdded', onAdded); } catch (_) { /* ignore */ } }); } catch (_) { /* ignore */ }
    return panel;
  }

  function screenSettings() {
    setBack(() => go('tasks', 'back'));
    const u = S.user || {};
    const ROLE = { admin: 'администратор', member: 'участник', viewer: 'наблюдатель' };
    return h('section', null,
      backLink('Задачи', () => go('tasks', 'back')),
      h('h1', { class: 'appbar__title' }, 'Настройки'),
      homeScreenPanel(),
      h('div', { class: 'panel' },
        h('span', { class: 'panel__title' }, 'Учётная запись'),
        h('span', null, `${u.name || ''}${u.role ? ` · ${ROLE[u.role] || u.role}` : ''}`),
        h('span', { class: 'muted' }, 'Пароль, Face ID и привязка Telegram настраиваются в веб-версии студии, в профиле.')));
  }

  // ───────────────────────── экран: новая задача ─────────────────────────

  function segmented(name, options, value, onChange) {
    return h('div', { class: 'seg' }, options.map(([v, label]) => h('label', { class: 'seg__opt' },
      h('input', { type: 'radio', name, value: v, checked: v === value, on: { change: () => { haptic.select(); onChange(v); } } }),
      h('span', null, label))));
  }

  function screenNew() {
    const back = () => go('tasks', 'back');
    setBack(back);
    const d = S.draft;
    const chip = maskChip();
    const ta = h('textarea', {
      id: 'task-text', maxlength: '20000', 'aria-describedby': 'task-hint',
      placeholder: 'Например: блокировка карты из приложения Milliy с подтверждением по SMS',
    });
    ta.value = d.text;

    const agentChips = [...S.agents.values()].filter((a) => a.id !== 'jarvis').map((a) => {
      const info = agentInfo(a.id);
      return h('label', { class: 'chip' },
        h('input', {
          type: 'checkbox', value: a.id, checked: d.agents.has(a.id),
          on: { change: (e) => { if (e.target.checked) d.agents.add(a.id); else d.agents.delete(a.id); haptic.select(); } },
        }),
        h('span', null, h('span', { class: 'chip__check', 'aria-hidden': 'true' }), mono(a.id, true), info.name));
    });
    const agentsBox = h('div', { class: 'chips', hidden: d.mode !== 'manual' }, agentChips);

    // Скриншоты: закрашиваются на телефоне (автопоиск + ручная правка), уходит только копия
    if (!Array.isArray(d.shots)) d.shots = [];
    const Shots = window.Shots || null;
    let shotBusy = false;
    let shotsAllowed = null; // политика администратора
    const shotInput = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/*', multiple: true, hidden: true });
    const shotThumbs = h('div', { class: 'shots-thumbs', 'aria-label': 'Прикреплённые скриншоты' });
    const shotBtn = h('button', { type: 'button', class: 'btn', on: { click: () => shotInput.click() } }, '📎 Прикрепить скриншот');
    const renderShots = () => {
      shotThumbs.replaceChildren(...d.shots.map((sh, i) => h('div', { class: 'shots-thumb' },
        h('img', { src: sh.url, alt: `Скриншот ${i + 1}, данные закрашены` }),
        h('button', { type: 'button', class: 'shots-x', 'aria-label': `Убрать скриншот ${i + 1}`, on: { click: () => { URL.revokeObjectURL(sh.url); d.shots.splice(i, 1); renderShots(); } } }, '×'))));
      shotBtn.disabled = shotBusy || !Shots || d.shots.length >= (Shots ? Shots.MAX_COUNT : 0);
      shotBtn.hidden = !Shots || shotsAllowed === false;
    };
    if (Shots) Shots.policy().then((p) => { shotsAllowed = !!p.enabled; renderShots(); }, () => {});
    const addShots = async (files) => {
      if (!Shots || !files.length) return;
      const room = Shots.MAX_COUNT - d.shots.length;
      if (room <= 0) { toast(`Не больше ${Shots.MAX_COUNT} скриншотов на задачу`, 'error'); return; }
      shotBusy = true;
      renderShots();
      const epoch = Shots.generation(); // сменится, когда сессия закончится, — оставшиеся файлы не открываем
      try {
        for (const f of files.slice(0, room)) {
          if (Shots.generation() !== epoch) break;
          let r = null;
          try { r = await Shots.edit(f); } catch (e) { toast('Скриншот не открылся: ' + e.message, 'error'); }
          if (r && (S.draft !== d || Shots.generation() !== epoch)) { URL.revokeObjectURL(r.url); r = null; break; }
          if (r) { d.shots.push(r); haptic.note('success'); }
        }
      } finally {
        shotBusy = false;
        renderShots();
      }
    };
    shotInput.addEventListener('change', () => {
      const files = Array.from(shotInput.files || []).filter((f) => Shots && Shots.isImage(f));
      shotInput.value = '';
      addShots(files);
    });
    renderShots();
    const depthHint = h('p', { class: 'hint' }, DEPTH_HINT[d.depth]);

    const s = h('section', null,
      backLink('Задачи', back),
      h('h1', null, 'Новая задача'),
      h('div', { class: 'field' },
        h('label', { class: 'field__label', for: 'task-text' }, 'Что нужно сделать'),
        ta,
        chip.el,
        h('div', { class: 'shots-row' }, shotBtn, shotInput),
        shotThumbs),
      h('p', { class: 'hint', id: 'task-hint' }, 'Номера карт, телефоны и другие персональные данные заменяются метками ещё на телефоне, а на скриншотах — закрашиваются. Исходные значения остаются только на этом устройстве.'),
      h('fieldset', null,
        h('legend', null, 'Состав агентов'),
        segmented('mode', [['auto', 'Авто'], ['manual', 'Выбрать агентов']], d.mode, (v) => { d.mode = v; agentsBox.hidden = v !== 'manual'; }),
        agentsBox),
      h('fieldset', null,
        h('legend', null, 'Глубина проработки'),
        segmented('depth', DEPTHS, d.depth, (v) => { d.depth = v; depthHint.textContent = DEPTH_HINT[v]; }),
        depthHint));

    const closingGuard = () => {
      if (!ver('6.2')) return;
      try { if (ta.value.trim()) tg.enableClosingConfirmation(); else tg.disableClosingConfirmation(); } catch (_) { /* ignore */ }
    };
    const preview = () => {
      const lib = maskLib();
      if (!lib) { chip.error('Модуль маскирования не загрузился — отправка недоступна. Закройте и откройте приложение.'); return; }
      if (!ta.value.trim()) { chip.clear(); return; }
      try { chip.show(lib.mask(ta.value, lib.newState()).found); } catch (_) { chip.error('Не удалось проверить текст на персональные данные'); }
    };
    let timer = null;
    ta.addEventListener('paste', (e) => {
      if (!Shots) return;
      const files = Shots.filesFromClipboard(e);
      if (!files.length) return;
      e.preventDefault();
      addShots(files);
    });
    ta.addEventListener('input', () => {
      d.text = ta.value;
      clearTimeout(timer);
      timer = setTimeout(preview, 250);
      closingGuard();
    });
    preview();
    closingGuard();
    onLeave(() => {
      clearTimeout(timer);
      if (ver('6.2')) { try { tg.disableClosingConfirmation(); } catch (_) { /* ignore */ } }
    });

    let busy = false;
    const fail = (msg, focusEl) => { haptic.note('error'); toast(msg, 'error'); if (focusEl) focusEl.focus(); };
    async function submit() {
      if (busy) return;
      const text = ta.value.trim();
      if (text.length < 10) return fail('Опишите задачу подробнее — хотя бы одно-два предложения.', ta);
      if (d.mode === 'manual' && !d.agents.size) return fail('Выберите хотя бы одного агента или режим «Авто».');
      const lib = maskLib();
      if (!lib) return fail('Модуль маскирования не загрузился: без него задачу отправить нельзя.');
      let masked;
      try { masked = lib.mask(text, lib.newState()); } catch (_) { masked = null; }
      if (!masked || typeof masked.text !== 'string') return fail('Не удалось замаскировать текст — задача не отправлена.');
      if (shotBusy) return fail('Дождитесь, пока скриншот будет закрашен и прикреплён.');

      haptic.tap('medium');
      busy = true;
      setMainBusy(true);
      saveMask('pending', masked.state); // до создания прогона — во временном ключе
      try {
        const body = { task: masked.text, mode: d.mode, depth: d.depth };
        if (d.mode === 'manual') body.agents = [...d.agents];
        if (d.shots.length) body.images = d.shots.map((sh) => ({ mediaType: sh.mediaType, data: sh.data, redaction: sh.redaction }));
        const data = await api('POST', '/api/runs', body);
        const run = data && data.run;
        if (!run || run.id == null) throw new ApiError(500, 'internal', DEFAULT_ERR[500]);
        saveMask(run.id, masked.state);
        removeMask('pending');
        d.shots.forEach((sh) => URL.revokeObjectURL(sh.url));
        S.draft = { text: '', mode: d.mode, depth: d.depth, agents: new Set(d.agents), shots: [] };
        S.runs = null;
        if (ver('6.2')) { try { tg.disableClosingConfirmation(); } catch (_) { /* ignore */ } }
        haptic.note('success');
        toast('Задача отправлена: JARVIS составляет план');
        go(routeHash({ name: 'run', runId: run.id }));
      } catch (e) {
        fail(errorText(e));
      } finally {
        busy = false;
        setMainBusy(false);
      }
    }
    setMain({ text: 'Отправить JARVIS', onClick: submit });
    return s;
  }

  // ───────────────────────── подтверждение биометрией ─────────────────────────

  /** Отпечаток / Face ID через BiometricManager (Bot API 7.2+); если недоступно — обычное подтверждение. */
  async function confirmApproval(question) {
    const bm = ver('7.2') ? tg.BiometricManager : null;
    if (bm) {
      try {
        if (!bm.isInited) await withTimeout(new Promise((resolve) => bm.init(() => resolve())), 5000);
        if (bm.isInited && bm.isBiometricAvailable) {
          if (!bm.isAccessGranted && !bm.isAccessRequested) {
            await withTimeout(new Promise((resolve) => bm.requestAccess(
              { reason: 'Agent Studio подтверждает запуск планов отпечатком или Face ID' }, () => resolve())), 120000);
          }
          if (bm.isAccessGranted) {
            const ok = await withTimeout(new Promise((resolve) => bm.authenticate(
              { reason: 'Подтвердите запуск плана' }, (success) => resolve(!!success))), 120000, false);
            return ok ? { ok: true } : { ok: false, message: 'Подтверждение не прошло — план не запущен.' };
          }
          // Доступ к биометрии запрещён пользователем — переходим к обычному подтверждению.
        }
      } catch (_) { /* старый клиент — обычное подтверждение */ }
    }
    return (await confirmDialog(question)) ? { ok: true } : { ok: false };
  }

  // ───────────────────────── экран: прогон ─────────────────────────

  function screenRun(route) {
    const runId = route.runId;
    const back = () => go('tasks', 'back');
    setBack(back);
    const R = {
      run: null, steps: [], artifacts: [], logs: [], summary: null,
      live: false, es: null, alive: true, retries: 0, approvalKey: null, mainOn: false,
      approving: false, scrolledToFiles: !route.files,
    };
    const titleEl = h('h1', null, 'Загрузка…');
    const metaEl = h('div', { class: 'card__row run-head__meta' });
    const body = h('div', { class: 'run-body' }, h('div', { class: 'skeleton' }), h('div', { class: 'skeleton' }));
    const s = h('section', null, backLink('Задачи', back), titleEl, metaEl, body);

    let queued = false;
    const schedule = () => {
      if (queued || !R.alive) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; if (R.alive) draw(); });
    };
    let refetchTimer = null;
    const refetch = (delay = 400) => { clearTimeout(refetchTimer); refetchTimer = setTimeout(load, delay); };

    async function load() {
      try {
        const data = await api('GET', `/api/runs/${enc(runId)}`);
        if (!R.alive) return;
        R.run = data.run || null;
        R.steps = Array.isArray(data.steps) ? data.steps : [];
        R.artifacts = Array.isArray(data.artifacts) ? data.artifacts : [];
        schedule();
      } catch (e) {
        if (!R.alive) return;
        if (!R.run) {
          titleEl.textContent = 'Задача недоступна';
          fill(body, errorPanel(e, load));
        } else {
          toast(errorText(e), 'error');
        }
      }
    }

    function setApproveButton(on, errBox) {
      if (on) {
        setMain({ text: 'Утвердить отпечатком или Face ID', onClick: () => approve(errBox) });
        R.mainOn = true;
      } else if (R.mainOn) {
        setMain(null);
        R.mainOn = false;
      }
    }

    function draw() {
      const run = R.run;
      if (!run) return;
      const title = unmaskFor(runId, run.title) || 'Без названия';
      if (titleEl.textContent !== title) titleEl.textContent = title;
      const active = run.status === 'planning' || run.status === 'running';
      fill(metaEl,
        badge(RUN_STATUS, run.status),
        active ? h('span', { class: `live${R.live ? '' : ' live--off'}` },
          h('span', { class: 'live__dot', 'aria-hidden': 'true' }), R.live ? 'Обновляется в реальном времени' : 'Переподключаюсь…') : null);

      if (run.status === 'awaiting_approval') {
        const plan = run.plan || {};
        const key = `${run.updatedAt || ''}|${(Array.isArray(plan.steps) ? plan.steps : []).map((x) => x.id).join(',')}`;
        if (R.approvalKey !== key) {
          R.approvalKey = key;
          fill(body, ...approvalView());
        }
        return;
      }
      R.approvalKey = null;
      setApproveButton(false);
      fill(body, ...progressView());
      if (!R.scrolledToFiles) {
        R.scrolledToFiles = true;
        const files = body.querySelector('#files');
        if (files) files.scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' });
      }
    }

    // — утверждение плана —
    function planStepItem(st, i, pos) {
      const info = agentInfo(st.agent);
      const after = Array.isArray(st.dependsOn) && st.dependsOn.length ? depList(st.dependsOn, pos) : '';
      const extra = [];
      if (st.instructions) extra.push(h('p', null, unmaskFor(runId, st.instructions)));
      if (Array.isArray(st.artifacts) && st.artifacts.length) extra.push(h('p', { class: 'hint' }, `Артефакты: ${st.artifacts.join(', ')}`));
      if (Array.isArray(st.criteria) && st.criteria.length) {
        extra.push(h('div', null, h('span', { class: 'hint' }, 'Критерии приёмки:'),
          h('ul', null, st.criteria.map((c) => h('li', null, unmaskFor(runId, c))))));
      }
      const rowKids = [
        mono(st.agent),
        h('span', { class: 'row__main' },
          h('span', { class: 'sr-only' }, `${info.name}: `),
          h('span', { class: 'row__title' }, `${i + 1}. ${unmaskFor(runId, st.title) || 'Шаг'}`)),
        after ? h('span', { class: 'row__meta' }, `после ${after}`) : null,
      ];
      if (!extra.length) return h('li', null, h('div', { class: 'row' }, rowKids));
      return h('li', null, h('details', { class: 'plan-step' },
        h('summary', { class: 'row' }, rowKids, h('span', { class: 'row__chev', 'aria-hidden': 'true' }, '▾')),
        h('div', { class: 'plan-step__body' }, extra)));
    }

    function showErr(box, e) {
      box.hidden = false;
      fill(box,
        h('span', { class: 'panel__title' }, e && e.code === 'budget_exceeded' ? 'Не хватает бюджета' : 'Не получилось'),
        h('span', null, errorText(e)),
        e && (e.code === 'budget_exceeded' || e.code === 'stepup_required')
          ? h('button', { type: 'button', class: 'btn btn--link', on: { click: () => openExternal(webUrl(`run=${enc(runId)}`)) } }, 'Открыть в веб-версии')
          : null);
      box.scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
    }

    function approvalView() {
      const run = R.run;
      const plan = run.plan || {};
      const steps = Array.isArray(plan.steps) ? plan.steps : [];
      const pos = new Map(steps.map((st, i) => [st.id, i + 1]));
      const out = [
        h('h2', null, `План JARVIS · ${steps.length} ${plural(steps.length, 'шаг', 'шага', 'шагов')}`),
        h('ol', { class: 'list' }, steps.map((st, i) => planStepItem(st, i, pos))),
        h('div', { class: 'estimate' },
          h('span', { class: 'hint' }, `Оценка · глубина «${DEPTH_LABEL[run.depth] || run.depth || '—'}»`),
          h('span', { class: 'estimate__value' }, estimateText(run.estimate) || '—')),
      ];
      if (plan.summary) out.push(h('p', { class: 'hint' }, unmaskFor(runId, plan.summary)));
      if (Array.isArray(plan.excluded) && plan.excluded.length) {
        out.push(h('div', { class: 'panel' },
          h('span', { class: 'panel__title' }, 'Не привлечены'),
          h('ul', { class: 'plain-list' }, plan.excluded.map((x) => h('li', null, `${agentInfo(x.agent).name}: ${unmaskFor(runId, x.reason)}`)))));
      }
      const errBox = h('div', { class: 'panel panel--error', role: 'alert', hidden: true });
      out.push(errBox);

      if (!isOwner(run)) {
        setApproveButton(false);
        out.push(h('p', { class: 'hint' }, `План утверждает автор задачи${run.owner && run.owner.name ? ` — ${run.owner.name}` : ''}.`));
        return out;
      }

      // «Попросить изменить»: отзыв маскируется тем же состоянием, что и задача
      const fb = h('textarea', { class: 'short', id: 'replan-text', maxlength: '4000', placeholder: 'Например: без шага UI, добавить нагрузочное тестирование' });
      const fbChip = maskChip();
      const sendBtn = h('button', { type: 'button', class: 'btn btn--primary' }, 'Отправить JARVIS');
      const formId = uid('replan');
      const form = h('div', { class: 'panel', id: formId, hidden: true },
        h('label', { class: 'field__label', for: 'replan-text' }, 'Что изменить в плане'), fb, fbChip.el, sendBtn);
      const toggle = h('button', { type: 'button', class: 'btn', 'aria-expanded': 'false', 'aria-controls': formId }, 'Попросить изменить');
      toggle.addEventListener('click', () => {
        haptic.tap();
        const open = form.hidden;
        form.hidden = !open;
        toggle.setAttribute('aria-expanded', String(open));
        if (open) fb.focus();
      });
      let fbTimer = null;
      fb.addEventListener('input', () => {
        clearTimeout(fbTimer);
        fbTimer = setTimeout(() => {
          const lib = maskLib();
          if (!lib) { fbChip.error('Модуль маскирования не загрузился — отправка недоступна'); return; }
          if (!fb.value.trim()) { fbChip.clear(); return; }
          try { fbChip.show(lib.mask(fb.value, cloneState(loadMask(runId)) || lib.newState()).found); } catch (_) { fbChip.clear(); }
        }, 250);
      });
      onLeave(() => clearTimeout(fbTimer));
      sendBtn.addEventListener('click', () => replan(fb, sendBtn, errBox));

      const rejectBtn = h('button', { type: 'button', class: 'btn btn--danger' }, 'Отклонить');
      rejectBtn.addEventListener('click', () => reject(rejectBtn, errBox));

      out.push(
        h('div', { class: 'btn-row' }, toggle, rejectBtn),
        form,
        h('button', { type: 'button', class: 'btn btn--link', on: { click: () => openExternal(webUrl(`run=${enc(runId)}`)) } }, 'Изменить план в веб-версии'),
        h('p', { class: 'approve-note' }, 'Отпечаток не покидает телефон: проверку делает Telegram на устройстве'),
      );
      setApproveButton(true, errBox);
      return out;
    }

    async function approve(errBox) {
      if (R.approving || !R.run) return;
      haptic.tap('medium');
      errBox.hidden = true;
      const est = estimateText(R.run.estimate);
      const title = unmaskFor(runId, R.run.title);
      const confirmed = await confirmApproval(`Запустить план «${title}»?${est ? ` Оценка ${est}.` : ''}`);
      if (!R.alive) return;
      if (!confirmed.ok) {
        if (confirmed.message) { haptic.note('error'); showErr(errBox, { message: confirmed.message }); }
        return;
      }
      R.approving = true;
      setMainBusy(true);
      try {
        const data = await api('POST', `/api/runs/${enc(runId)}/approve`, { via: 'telegram', initData: tg.initData });
        if (!R.alive) return;
        if (data && data.pending === 'telegram_confirm') {
          // 202: план ещё не утверждён — бот прислал в чат одноразовую кнопку подтверждения
          if (data.run) R.run = data.run;
          haptic.note('success');
          toast(data.message || 'Подтвердите утверждение кнопкой в чате с ботом');
          schedule();
          return;
        }
        if (data && data.run) R.run = data.run;
        S.runs = null;
        haptic.note('success');
        toast('План утверждён: агенты приступили к работе');
        schedule();
        refetch(300);
      } catch (e) {
        haptic.note('error');
        if (R.alive) showErr(errBox, e);
      } finally {
        R.approving = false;
        setMainBusy(false);
      }
    }

    async function reject(btn, errBox) {
      haptic.tap();
      if (!(await confirmDialog('Отклонить план? Задача будет закрыта без запуска агентов.'))) return;
      btn.disabled = true;
      try {
        const data = await api('POST', `/api/runs/${enc(runId)}/reject`, {});
        if (!R.alive) return;
        R.run = (data && data.run) || { ...R.run, status: 'rejected' };
        S.runs = null;
        haptic.note('success');
        toast('План отклонён');
        schedule();
      } catch (e) {
        haptic.note('error');
        if (R.alive) showErr(errBox, e);
      } finally {
        btn.disabled = false;
      }
    }

    async function replan(fb, btn, errBox) {
      const text = fb.value.trim();
      if (text.length < 3) { haptic.note('warning'); toast('Напишите, что изменить в плане', 'error'); fb.focus(); return; }
      const lib = maskLib();
      if (!lib) { haptic.note('error'); toast('Модуль маскирования не загрузился: отзыв отправить нельзя', 'error'); return; }
      let masked;
      try { masked = lib.mask(text, loadMask(runId) || lib.newState()); } catch (_) { masked = null; }
      if (!masked || typeof masked.text !== 'string') { haptic.note('error'); toast('Не удалось замаскировать отзыв', 'error'); return; }
      saveMask(runId, masked.state); // состояние только растёт — сохранить заранее безопасно
      haptic.tap('medium');
      btn.disabled = true;
      try {
        const data = await api('POST', `/api/runs/${enc(runId)}/replan`, { feedback: masked.text });
        if (!R.alive) return;
        if (data && data.run) R.run = data.run;
        R.approvalKey = null;
        haptic.note('success');
        toast('Отзыв отправлен: JARVIS пересобирает план');
        schedule();
      } catch (e) {
        haptic.note('error');
        if (R.alive) showErr(errBox, e);
      } finally {
        btn.disabled = false;
      }
    }

    async function stopRun() {
      haptic.tap();
      if (!(await confirmDialog('Остановить прогон? Готовые артефакты сохранятся.'))) return;
      try {
        const data = await api('POST', `/api/runs/${enc(runId)}/stop`, {});
        if (!R.alive) return;
        if (data && data.run) R.run = data.run;
        haptic.note('success');
        toast('Прогон остановлен');
        schedule();
      } catch (e) {
        haptic.note('error');
        toast(errorText(e), 'error');
      }
    }

    // — ход прогона —
    function stepsList() {
      const steps = [...R.steps].sort((a, b) => (Number(a.idx) || 0) - (Number(b.idx) || 0));
      const pos = new Map(steps.map((st, i) => [st.id, i + 1]));
      return h('ol', { class: 'list' }, steps.map((st, i) => {
        const info = agentInfo(st.agent);
        const ss = STEP_STATUS[st.status] || { icon: '•', text: String(st.status || '') };
        let statusText = ss.text;
        if (st.status === 'pending' && Array.isArray(st.dependsOn) && st.dependsOn.length) {
          const deps = depList(st.dependsOn, pos);
          if (deps) statusText = `Ждёт ${st.dependsOn.length > 1 ? 'шагов' : 'шага'} ${deps}`;
        }
        if (st.status === 'accepted' && Number(st.round) > 1) statusText += ` · ${st.round} ${plural(Number(st.round), 'круг', 'круга', 'кругов')}`;
        if (st.status === 'rework' && st.round) statusText += ` · круг ${st.round}`;
        const remark = st.review && Array.isArray(st.review.remarks) && st.review.remarks.length ? st.review.remarks[0] : null;
        return h('li', { class: 'row' },
          mono(st.agent),
          h('span', { class: 'row__main' },
            h('span', { class: 'sr-only' }, `${info.name}: `),
            h('span', { class: 'row__title' }, `${i + 1} · ${unmaskFor(runId, st.title) || 'Шаг'}`),
            h('span', { class: `row__status row__status--${st.status || 'pending'}` },
              h('span', { 'aria-hidden': 'true' }, `${ss.icon} `), statusText,
              Number(st.costUsd) > 0 ? h('span', { class: 'row__cost' }, ` · $${money(st.costUsd)}`) : null),
            st.status === 'rework' && remark ? h('span', { class: 'row__sub' }, `Замечание JARVIS: ${unmaskFor(runId, remark)}`) : null));
      }));
    }

    function latestArtifacts() {
      const byKey = new Map();
      for (const a of R.artifacts) {
        const k = a.key || a.name || a.id;
        const prev = byKey.get(k);
        if (!prev || (Number(a.version) || 0) >= (Number(prev.version) || 0)) byKey.set(k, a);
      }
      return [...byKey.values()];
    }

    function artifactsSection() {
      const arts = latestArtifacts();
      const sec = h('div', { class: 'artifacts', id: 'files' });
      if (!arts.length) {
        if (R.run.status === 'done') sec.append(h('p', { class: 'hint' }, 'Артефактов нет.'));
        return sec;
      }
      sec.append(
        h('h2', { class: 'section-title' }, `Артефакты · ${arts.length}`),
        h('ul', { class: 'list' }, arts.map((a) => h('li', null, h('button', {
          type: 'button', class: 'row art-row',
          on: { click: () => { haptic.tap(); go(routeHash({ name: 'artifact', runId, artId: a.id })); } },
        },
        h('span', { class: 'row__main' },
          h('span', { class: 'row__title' }, unmaskFor(runId, a.name) || 'Артефакт'),
          a.version ? h('span', { class: 'row__sub' }, `версия ${a.version}`) : null),
        h('span', { class: 'kind' }, a.kind || 'txt'),
        h('span', { class: 'row__chev', 'aria-hidden': 'true' }, '›'))))));
      return sec;
    }

    function progressView() {
      const run = R.run;
      const out = [];
      if (run.approvedAt) {
        const via = run.approvedVia === 'telegram' ? ' в Telegram' : run.approvedVia === 'web' ? ' в веб-версии' : '';
        out.push(h('p', { class: 'hint' }, `План утверждён ${when(run.approvedAt)}${via}`));
      }
      if (run.status === 'planning') {
        out.push(h('div', { class: 'panel' }, h('div', { class: 'card__row' },
          h('span', { class: 'spinner spinner--sm', 'aria-hidden': 'true' }),
          h('span', null, 'JARVIS составляет план. Бот пришлёт сообщение, когда его можно будет утвердить.'))));
      } else {
        const est = estimateText(run.estimate);
        out.push(h('div', { class: 'estimate' },
          h('span', { class: 'hint' }, est ? `Потрачено · оценка ${est}` : 'Потрачено'),
          h('span', { class: 'estimate__value' }, `$${money(run.costUsd)}`)));
      }
      if (run.status === 'failed' && run.error) {
        out.push(h('div', { class: 'panel panel--error', role: 'alert' },
          h('span', { class: 'panel__title' }, 'Прогон остановлен с ошибкой'),
          h('span', null, unmaskFor(runId, run.error))));
      }
      if (run.status === 'done' && R.summary) {
        out.push(h('div', { class: 'panel' }, h('span', { class: 'panel__title' }, 'Итог'), h('span', null, unmaskFor(runId, R.summary))));
      }
      if (R.steps.length) out.push(h('h2', { class: 'section-title' }, 'Шаги'), stepsList());
      if ((run.status === 'running' || run.status === 'planning') && isOwner(run)) {
        out.push(h('button', { type: 'button', class: 'btn btn--danger', on: { click: stopRun } }, 'Остановить прогон'));
      }
      const logs = R.logs.slice(-5).reverse();
      if (logs.length) {
        out.push(h('h2', { class: 'section-title' }, 'Журнал JARVIS'),
          h('div', { class: 'panel' }, h('ol', { class: 'log' }, logs.map((l) => h('li', null,
            h('span', { class: `log__lvl${l.level === 'warn' ? ' log__warn' : l.level === 'error' ? ' log__error' : ''}`, 'aria-hidden': 'true' },
              l.level === 'error' ? '✕' : l.level === 'warn' ? '!' : '•'),
            l.level === 'error' ? h('span', { class: 'sr-only' }, 'Ошибка: ') : l.level === 'warn' ? h('span', { class: 'sr-only' }, 'Внимание: ') : null,
            h('span', null, unmaskFor(runId, l.text)))))));
      }
      out.push(artifactsSection());
      return out;
    }

    // — живые события (SSE) —
    function connect() {
      if (typeof EventSource !== 'function' || !R.alive) return;
      const es = new EventSource(`/api/runs/${enc(runId)}/events`);
      R.es = es;
      const findStep = (id) => R.steps.find((x) => x.id === id);
      const on = (type, fn) => es.addEventListener(type, (ev) => {
        let d = null;
        try { d = JSON.parse(ev.data); } catch (_) { return; }
        if (R.alive && d && typeof d === 'object') fn(d);
      });
      on('run.status', (d) => {
        if (R.run && d.status) { R.run.status = d.status; if (d.error) R.run.error = d.error; }
        schedule();
        refetch();
      });
      on('plan.ready', (d) => {
        if (R.run) { if (d.plan) R.run.plan = d.plan; if (d.estimate) R.run.estimate = d.estimate; }
        refetch();
      });
      on('step.status', (d) => {
        const st = findStep(d.stepId);
        if (!st) { refetch(); return; }
        st.status = d.status;
        if (d.round != null) st.round = d.round;
        schedule();
      });
      on('step.review', (d) => {
        const st = findStep(d.stepId);
        if (!st) return;
        st.review = { accepted: !!d.accepted, remarks: Array.isArray(d.remarks) ? d.remarks : [], summary: d.summary || '' };
        if (d.round != null) st.round = d.round;
        schedule();
      });
      on('artifact', (d) => {
        const a = d.artifact;
        if (!a || a.id == null) return;
        const i = R.artifacts.findIndex((x) => x.id === a.id);
        if (i >= 0) R.artifacts[i] = a; else R.artifacts.push(a);
        schedule();
      });
      on('cost', (d) => {
        if (R.run && d.runCostUsd != null) R.run.costUsd = d.runCostUsd;
        const st = d.stepId ? findStep(d.stepId) : null;
        if (st && d.stepCostUsd != null) st.costUsd = d.stepCostUsd;
        schedule();
      });
      on('log', (d) => {
        if (!d.text) return;
        R.logs.push({ text: String(d.text), level: d.level || 'info', agent: d.agent || null });
        if (R.logs.length > 100) R.logs.splice(0, R.logs.length - 100);
        schedule();
      });
      on('run.done', (d) => {
        if (d.summary) R.summary = d.summary;
        if (R.run && d.costUsd != null) R.run.costUsd = d.costUsd;
        schedule();
        refetch();
      });
      es.onopen = () => { R.live = true; R.retries = 0; schedule(); };
      es.onerror = () => {
        R.live = false;
        schedule();
        if (es.readyState !== 2) return; // CONNECTING — браузер переподключится сам с Last-Event-ID
        es.close();
        R.es = null;
        if (!R.alive) return;
        const delay = Math.min(30000, 2000 * (2 ** R.retries));
        R.retries += 1;
        R.reconnectTimer = setTimeout(async () => {
          if (!R.alive) return;
          await reauth();
          R.logs = []; // новое соединение повторит журнал целиком
          load();
          connect();
        }, delay);
      };
    }

    load().then(() => { if (R.alive && R.run) connect(); });
    onLeave(() => {
      R.alive = false;
      clearTimeout(refetchTimer);
      clearTimeout(R.reconnectTimer);
      if (R.es) R.es.close();
    });
    return s;
  }

  // ───────────────────────── экран: артефакт ─────────────────────────

  /** Простой markdown → DOM. Ничего не интерпретируется как HTML: только textContent. */
  function renderMarkdown(src) {
    const root = h('div', { class: 'md' });
    const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
    const isList = (l) => /^\s*([-*+]|\d+[.)])\s+/.test(l);
    const isBlockStart = (l) => /^\s*(```|~~~|#{1,6}\s|>|\|)/.test(l) || isList(l);
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const fence = /^\s*(```|~~~)/.exec(line);
      if (fence) {
        const buf = [];
        i += 1;
        while (i < lines.length && !lines[i].trim().startsWith(fence[1])) { buf.push(lines[i]); i += 1; }
        i += 1;
        root.append(h('pre', null, h('code', null, buf.join('\n'))));
        continue;
      }
      if (!line.trim()) { i += 1; continue; }
      const head = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
      if (head) {
        root.append(h(`h${Math.min(6, head[1].length + 1)}`, null, inline(head[2])));
        i += 1;
        continue;
      }
      if (/^\s*\|/.test(line)) { // таблицы — как текст, с горизонтальной прокруткой
        const buf = [];
        while (i < lines.length && /^\s*\|/.test(lines[i])) { buf.push(lines[i].trim()); i += 1; }
        root.append(h('pre', { class: 'md-table' }, buf.join('\n')));
        continue;
      }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { root.append(h('hr')); i += 1; continue; }
      if (/^\s*>/.test(line)) {
        const buf = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, '')); i += 1; }
        root.append(h('blockquote', null, inline(buf.join(' '))));
        continue;
      }
      if (isList(line)) {
        const isOrdered = (l) => /^\s*\d+[.)]\s+/.test(l);
        const ordered = isOrdered(line);
        const list = h(ordered ? 'ol' : 'ul');
        while (i < lines.length && isList(lines[i]) && isOrdered(lines[i]) === ordered) {
          const indent = (/^\s*/.exec(lines[i])[0].replace(/\t/g, '  ').length / 2) | 0;
          const li = h('li', null, inline(lines[i].replace(/^\s*([-*+]|\d+[.)])\s+/, '')));
          if (indent) li.style.setProperty('margin-left', `${Math.min(indent, 6) * 16}px`);
          list.append(li);
          i += 1;
        }
        root.append(list);
        continue;
      }
      const buf = [];
      while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) { buf.push(lines[i].trim()); i += 1; }
      if (!buf.length) { buf.push(line.trim()); i += 1; }
      root.append(h('p', null, inline(buf.join(' '))));
    }
    return root;
  }
  function inline(text) {
    const out = [];
    const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(__[^_]+__)/g;
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
      if (m.index > last) out.push(text.slice(last, m.index));
      const t = m[0];
      out.push(t[0] === '`' ? h('code', null, t.slice(1, -1)) : h('strong', null, t.slice(2, -2)));
      last = re.lastIndex;
    }
    if (last < text.length) out.push(text.slice(last));
    return out;
  }

  function screenArtifact(route) {
    const { runId, artId } = route;
    const back = () => go(routeHash({ name: 'run', runId }), 'back');
    setBack(back);
    const titleEl = h('h1', null, 'Артефакт');
    const metaEl = h('div', { class: 'card__row' });
    const content = h('div', { class: 'art-content' }, h('div', { class: 'skeleton' }));
    const s = h('section', null, backLink('Прогон', back), titleEl, metaEl, content);
    let alive = true;
    onLeave(() => { alive = false; });

    const show = (a) => {
      const lib = maskLib();
      const st = loadMask(runId);
      const unmasked = !!(lib && typeof lib.unmask === 'function' && st);
      titleEl.textContent = unmaskFor(runId, a.name) || 'Артефакт';
      const kind = String(a.kind || 'txt');
      fill(metaEl, h('span', { class: 'kind' }, kind), a.version ? h('span', { class: 'hint' }, `версия ${a.version}`) : null);

      const send = async () => {
        haptic.tap('medium');
        setMainBusy(true);
        try {
          await api('POST', '/api/tg/send-artifact', { artifactId: a.id });
          haptic.note('success');
          toast('Файл отправлен в чат с ботом');
        } catch (e) {
          haptic.note('error');
          toast(errorText(e), 'error');
        } finally {
          setMainBusy(false);
        }
      };
      setMain({ text: 'Отправить в чат', onClick: send });

      if (kind === 'html') {
        fill(content, h('div', { class: 'panel' },
          h('span', { class: 'panel__title' }, 'HTML-прототип'),
          h('span', null, 'Прототипы открываются только в веб-версии студии: внутри Telegram они не запускаются.'),
          h('button', { type: 'button', class: 'btn', on: { click: () => openExternal(webUrl(`run=${enc(runId)}`)) } }, 'Открыть в веб-версии')),
        h('p', { class: 'hint' }, 'В чат уходит версия с замаскированными данными.'));
        return;
      }

      let text = String(a.content == null ? '' : a.content);
      if (unmasked) { try { text = String(lib.unmask(text, st)); } catch (_) { /* показываем как есть */ } }
      const LIMIT = 300000;
      const cut = text.length > LIMIT;
      if (cut) text = text.slice(0, LIMIT);
      fill(content,
        unmasked
          ? h('span', { class: 'mask-state mask-state--open' }, h('span', { 'aria-hidden': 'true' }, '◉'), 'Маски сняты на этом устройстве')
          : h('span', { class: 'mask-state mask-state--masked' }, h('span', { 'aria-hidden': 'true' }, '◎'), 'Данные замаскированы'),
        kind === 'md' ? renderMarkdown(text) : h('pre', { class: 'plain' }, text),
        cut ? h('p', { class: 'hint' }, 'Показано начало файла. Полную версию откройте в веб-версии.') : null,
        h('p', { class: 'hint' }, unmasked
          ? 'В чат уходит версия с замаскированными данными: реальные значения остаются только здесь.'
          : 'Реальные значения видны только на устройстве, где создавали задачу. В чат уходит та же замаскированная версия.'));
    };

    (async () => {
      try {
        const data = await api('GET', `/api/artifacts/${enc(artId)}`);
        if (!alive) return;
        if (!data || !data.artifact) throw new ApiError(404, 'not_found', DEFAULT_ERR[404]);
        show(data.artifact);
      } catch (e) {
        if (alive) fill(content, errorPanel(e, () => go(routeHash(route), 'fade')));
      }
    })();
    return s;
  }

  // ───────────────────────── запуск ─────────────────────────

  async function start() {
    try {
      await authenticate();
    } catch (e) {
      if (e.status === 403) screenBlocked('not_linked', e.message);
      else if (e.status === 401) screenBlocked('expired', e.message);
      else screenBlocked('error', e.message);
      return;
    }
    await loadAgents();
    render('fade');
  }

  function boot() {
    // Файл, брошенный мимо, не открывается вместо мини-приложения
    const blockFileDrop = (e) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) e.preventDefault();
    };
    window.addEventListener('dragover', blockFileDrop);
    window.addEventListener('drop', blockFileDrop);
    if (tg) {
      try { tg.ready(); } catch (_) { /* ignore */ }
    }
    if (!tg || !tg.initData) { screenBlocked('outside'); return; }
    try { tg.expand(); } catch (_) { /* ignore */ }
    try { if (ver('6.1')) { tg.setHeaderColor('secondary_bg_color'); tg.setBackgroundColor('secondary_bg_color'); } } catch (_) { /* ignore */ }
    initButtons();

    // Маршрут при старте: #run=<id> (ссылки из уведомлений) или start_param вида run_<id>.
    let route = parseRoute();
    const sp = tg.initDataUnsafe && tg.initDataUnsafe.start_param;
    if (route.name === 'tasks' && typeof sp === 'string') {
      const m = /^run_([A-Za-z0-9_-]{1,64})$/.exec(sp);
      if (m) route = { name: 'run', runId: m[1] };
    }
    // Убираем служебные tgWebApp* (в том числе подписанный initData) из адресной строки.
    history.replaceState(null, '', `#${routeHash(route)}`);
    window.addEventListener('hashchange', () => { if (S.user) render('fade'); });
    start();
  }

  boot();
})();
