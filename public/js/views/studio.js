// Студия: основной экран v4 (sidebar, topbar, pipe, chat, rail, dock) на v5-архитектуре.
import { html, raw, setHtml, fmtUsd, debounce, initials, plural } from '../util.js';
import { post } from '../api.js';
import { store, subscribe, isAdmin, isViewer, setShowMasked } from '../state.js';
import { T, agentInfo, agentIds, avatar, artNo, chatBackdrop, STEP_STATUS, runStatusLabel, teamColor } from '../themes.js';
import { maskAvailable, maskText, savePending, commitPending, hasState } from '../masking.js';
import { RunSession } from './run.js';
import { openArchive } from './archive.js';
import { openArtifactViewer, downloadBundleMd, downloadBundleZip, copyBundle } from './artifacts.js';
import { Sound } from '../sound.js';
import { fx, tweenNumber, reduced } from '../motion.js';
import { toast, showError } from '../ui.js';

const MODE_LABEL = { auto: 'Авто', manual: 'Выбрать агентов', single: 'Один агент' };
const DEPTH_LABEL = { quick: 'Быстро', standard: 'Стандарт', full: 'Полный' };
const VIS_LABEL = { private: 'Только я', team: 'Команда' };
const SUGGEST = ['P2P перевод карта → карта', 'Блокировка карты', 'История транзакций', 'OTP авторизация', 'Открытие вклада'];
const foundByRun = new Map(); // runId → { items, summary, userId } — только в памяти
// Исходные значения видит только тот, кто отправил задачу (другой пользователь в той же вкладке — нет)
const ownFound = (id) => { const f = foundByRun.get(id); return f && f.userId === store.user?.id ? f : null; };
/** Забыть исходные значения, показанные при отправке (выход, истечение сессии). */
export function forgetLocalFound() { foundByRun.clear(); }
const DRAWER_MQ = ['(max-width:1180px)', '(max-width:900px)'].map((q) => matchMedia(q)); // как в studio.css

const S = {
  focus: 'all',
  mode: 'auto',
  picked: new Set(),
  single: null,
  depth: 'standard',
  visibility: 'private',
  session: null,
  conn: 'ok',
  sideOpen: false,
  railOpen: false,
  sending: false,
  prevStatus: new Map(),
  shots: [],        // закрашенные скриншоты к задаче: { mediaType, data, width, height, url, redaction }
  shotBusy: false,
  shotsAllowed: null, // политика администратора: false — кнопка скрепки скрыта
};

let root = null;
let ctx = null;
let unsubs = [];
let frame = 0;
const pending = new Set();

export function mountStudio(r, params, c) {
  root = r;
  ctx = c;
  setHtml(root, html`<div class="app view-in" id="studio">
      <aside class="sidebar" id="sidebar" aria-label="Агенты"></aside>
      <main class="main" id="main">
        <header class="topbar" id="topbar"></header>
        <div class="rule"></div>
        <nav class="pipe" id="pipe" aria-label="Шаги прогона"></nav>
        <div class="rule prog" id="prog" aria-hidden="true"><i></i></div>
        <div class="chatwrap">
          <section class="chat" id="chat" data-mode="team" aria-label="Ход работы"></section>
          <aside class="rail" id="rail" aria-label="Сводка и артефакты"></aside>
        </div>
        <div class="rule"></div>
        <div class="dock" id="dock"></div>
      </main>
      <div class="scrim" data-action="close-drawers" aria-hidden="true"></div>
    </div>`);
  const app = root.querySelector('#studio');
  app.addEventListener('click', onClick);
  app.addEventListener('submit', onSubmit);
  app.addEventListener('input', onInput);
  app.addEventListener('keydown', onKeydown);
  app.addEventListener('change', onChange);
  app.addEventListener('paste', onPaste);
  app.addEventListener('dragover', onDragOver);
  app.addEventListener('dragleave', onDragLeave);
  app.addEventListener('drop', onDrop);
  unsubs = [
    subscribe((w) => {
      if (w === 'theme') { renderAll(); S.session && S.session.renderAll(); if (!S.session) renderChatEmpty(); }
      if (w === 'masked') { S.session && S.session.renderAll(); renderTop(); renderRail(); }
      if (w === 'agents' || w === 'user') { renderAll(); }
    }),
  ];
  // Смена брейкпоинта (поворот планшета, изменение окна): панели становятся выезжающими и не должны
  // «проезжать» поверх чата — анимация нужна только при открытии/закрытии пользователем.
  const onBreakpoint = () => {
    app.classList.add('no-drawer-anim');
    requestAnimationFrame(() => requestAnimationFrame(() => app.classList.remove('no-drawer-anim')));
  };
  DRAWER_MQ.forEach((mq) => mq.addEventListener('change', onBreakpoint));
  unsubs.push(() => DRAWER_MQ.forEach((mq) => mq.removeEventListener('change', onBreakpoint)));
  // Выбор агентов по умолчанию для ручного режима
  if (!S.picked.size) agentIds().filter((id) => id !== 'jarvis').forEach((id) => S.picked.add(id));
  renderDock(true);
  renderAll();
  update(params);
  if (window.Shots && !isViewer()) {
    window.Shots.policy().then((p) => { S.shotsAllowed = !!p.enabled; if (root) renderDock(false); }, () => {});
  }
  return { unmount, update };
}

function unmount() {
  unsubs.forEach((u) => u());
  unsubs = [];
  if (S.session) { S.session.close(); S.session = null; }
  cancelAnimationFrame(frame);
  root = null;
}

export function update(params) {
  const id = params && params.runId;
  if (id) {
    if (S.session && S.session.id === id) return;
    openRun(id);
  } else {
    if (S.session) { S.session.close(); S.session = null; }
    S.conn = 'ok';
    renderAll();
    renderChatEmpty();
  }
}

// ── Прогон ───────────────────────────────────────────────────────────────────
async function openRun(id) {
  if (S.session) S.session.close();
  S.prevStatus = new Map();
  const ses = new RunSession(id, {
    stream: () => root && root.querySelector('#stream'),
    changed: (what) => schedule(what),
    conn: (st) => {
      S.conn = st;
      schedule('top');
      // поток закрыт сервером (например, сессия истекла) — проверим авторизацию: 401 уведёт на экран входа
      if (st === 'closed') import('../api.js').then(({ get }) => get('/api/me').catch(() => {}));
      // revoked: сервер отозвал поток. Нет сессии → 401 уведёт на вход; сессия есть → пропал доступ к прогону
      if (st === 'revoked') {
        import('../api.js').then(({ get }) => get('/api/me')).then(() => {
          if (S.session !== ses) return;
          toast('Доступ к прогону закрыт: владелец ограничил видимость или прогон удалён.', 'warn', 7000);
          ctx.go('#studio');
        }).catch(() => {});
      }
    },
    speaking: (agent, on) => setSpeaking(agent, on),
    focusAgent: () => (S.focus === 'all' ? null : S.focus),
    localFound: ownFound(id),
  });
  S.session = ses;
  const chat = root.querySelector('#chat');
  setHtml(chat, html`${chatBackdrop()}<div class="stream" id="stream" role="log" aria-live="polite" aria-relevant="additions"><div class="arch-empty">Загрузка прогона…</div></div>`);
  renderAll();
  try {
    await ses.load();
    if (S.session !== ses) return;
    ses.renderAll();
    ses.connect();
    renderAll();
  } catch (e) {
    if (S.session !== ses) return;
    S.session = null;
    const msg = e.status === 404 || e.code === 'not_found' ? 'Прогон не найден или у вас нет к нему доступа.' : e.message;
    setHtml(root.querySelector('#stream'), html`<div class="empty-state err"><div class="es-t">Не удалось открыть прогон</div><div class="es-s">${msg}</div>
      <button type="button" class="arch-load-btn" data-action="new">Новая задача</button></div>`);
    renderAll();
  }
}

function schedule(what) {
  pending.add(what);
  if (!frame) frame = requestAnimationFrame(flush);
}

function flush() {
  frame = 0;
  if (!root) return;
  const w = new Set(pending);
  pending.clear();
  if (w.has('all') || w.has('run')) { renderAll(); return; }
  if (w.has('steps')) { renderSidebar(); renderPipe(); renderRail(); renderTop(); return; }
  if (w.has('artifacts')) { renderRail(); renderTop(); }
  if (w.has('cost') || w.has('top')) renderTop();
}

function renderAll() {
  if (!root) return;
  renderSidebar();
  renderTop();
  renderPipe();
  renderRail();
  renderDock(false);
  const chat = root.querySelector('#chat');
  if (chat) {
    const single = S.focus !== 'all';
    chat.dataset.mode = single ? 'single' : 'team';
    chat.style.setProperty('--ac', single ? agentInfo(S.focus).color : 'var(--accent)');
    // фон чата зависит от темы — пересобираем при смене
    const bg = chat.querySelector('.chatbg');
    const want = store.theme === 'office' ? '' : store.theme === 'starwars' ? 'sw' : 'im';
    const have = bg ? (bg.classList.contains('sw') ? 'sw' : 'im') : '';
    if (want !== have) {
      if (bg) bg.remove();
      const tmp = document.createElement('div');
      setHtml(tmp, chatBackdrop());
      if (tmp.firstElementChild) chat.prepend(tmp.firstElementChild);
    }
    chat.querySelectorAll('.step-msg').forEach((m) => m.classList.toggle('focus', single && m.dataset.agent === S.focus));
  }
}

// ── Sidebar ──────────────────────────────────────────────────────────────────
function renderSidebar() {
  const sb = root.querySelector('#sidebar');
  if (!sb) return;
  const th = T();
  const ses = S.session;
  const ids = agentIds();
  const prev = S.prevStatus;
  const rows = ids.map((id) => {
    const a = agentInfo(id);
    const st = ses ? ses.agentStatus(id) : null;
    const meta = st ? STEP_STATUS[st] : null;
    const pip = meta ? meta.pip : 'idle';
    const changed = ses && prev.has('a:' + id) && prev.get('a:' + id) !== st;
    prev.set('a:' + id, st);
    return html`<button type="button" class="agent ${S.focus === id ? 'active' : ''} ${changed && !reduced() ? 'fx-pulse' : ''}" data-action="focus" data-id="${id}" style="--c:${a.color};--fx-c:${a.color}" aria-pressed="${S.focus === id ? 'true' : 'false'}">
      ${avatar(id, ses && ses.speaking.has(id) ? 'speaking' : '')}
      <span class="agent-i"><span class="agent-n">${a.name}</span><span class="agent-r">${a.short} · ${meta ? html`<em class="ast ast-${st}">${meta.label}</em>` : a.sub}</span></span>
      <span class="st ${pip}" ${meta ? raw(`title="${meta.label}"`) : ''}></span></button>`;
  });
  const busy = ses ? ids.filter((id) => ['running', 'rework', 'review'].includes(ses.agentStatus(id))).length : 0;
  setHtml(sb, html`
    <div class="logo"><div class="logo-mark" style="position:relative">${th.mark}</div>
      <div><div class="logo-t">${th.logo}</div><div class="logo-s">${th.logoSub}</div></div></div>
    <div class="rule"></div>
    <div class="paneh"><span class="panet">${th.paneAgents}</span><span class="panec">${busy ? `${busy} в работе` : `${ids.length} онлайн`}</span></div>
    <div class="agents" role="group" aria-label="${th.paneAgents}">
      <button type="button" class="agent team ${S.focus === 'all' ? 'active' : ''}" data-action="focus" data-id="all" style="--c:${teamColor()}" aria-pressed="${S.focus === 'all' ? 'true' : 'false'}">
        ${avatar('all')}
        <span class="agent-i"><span class="agent-n">${th.teamName}</span><span class="agent-r">${th.teamSub}</span></span>
        <span class="st live"></span></button>
      ${rows}
    </div>`);
}

function setSpeaking(agent, on) {
  if (!root) return;
  root.querySelectorAll(`.sidebar .av[data-av="${CSS.escape(agent)}"], .rail .av[data-av="${CSS.escape(agent)}"]`).forEach((el) => el.classList.toggle('speaking', on));
}

// ── Topbar ───────────────────────────────────────────────────────────────────
function renderTop() {
  const top = root.querySelector('#topbar');
  if (!top) return;
  const th = T();
  const ses = S.session;
  const run = ses?.run;
  let title, sub, target, targetStyle = '';
  if (run) {
    title = ses.um(run.title || run.task || 'Прогон');
    const modeTxt = run.mode === 'single' ? 'один агент' : run.mode === 'manual' ? 'выбранные агенты' : 'авто';
    sub = `${runStatusLabel(run.status)} · ${modeTxt} · ${(DEPTH_LABEL[run.depth] || run.depth || '').toLowerCase()} · ${run.visibility === 'team' ? 'видит команда' : 'только владелец'}${run.owner && run.owner.id !== store.user?.id ? ` · ${run.owner.name}` : ''}`;
    if (run.mode === 'single' && run.agents && run.agents[0]) {
      const a = agentInfo(run.agents[0]);
      target = a.name;
      targetStyle = `color:${a.color};border-color:${a.color};background:color-mix(in srgb,${a.color} 10%,transparent)`;
    } else if (run.mode === 'manual' && run.agents) target = `${run.agents.length} ${plural(run.agents.length, 'агент', 'агента', 'агентов')}`;
    else target = th.target;
  } else if (S.focus !== 'all') {
    const a = agentInfo(S.focus);
    title = a.name;
    sub = `${a.short} · ${a.sub}`;
    target = a.name;
    targetStyle = `color:${a.color};border-color:${a.color};background:color-mix(in srgb,${a.color} 10%,transparent)`;
  } else {
    title = th.headTitle;
    sub = th.headSub;
    target = S.mode === 'single' && S.single ? agentInfo(S.single).name : S.mode === 'manual' ? `${S.picked.size} ${plural(S.picked.size, 'агент', 'агента', 'агентов')}` : th.target;
  }
  const est = run?.estimate;
  const cost = Number(run?.costUsd) || 0;
  const pct = est && est.highUsd ? Math.min(100, (cost / est.highUsd) * 100) : 0;
  const canStop = !!(run && ses.canControl() && ['planning', 'running'].includes(run.status));
  const arts = ses ? ses.artifacts.size : 0;
  const u = store.user;
  const connTxt = S.conn === 'reconnecting' ? '⟳ переподключение…' : S.conn === 'closed' ? '⚠ нет связи' : '';
  setHtml(top, html`
    <div class="tb-main">
      <button type="button" class="hbtn icon nav-side" data-action="toggle-side" aria-label="Агенты" aria-expanded="${S.sideOpen ? 'true' : 'false'}">☰</button>
      <div class="tb-txt"><h1 class="tb-t">${title}</h1><div class="tb-s">${sub}</div></div>
    </div>
    ${connTxt ? html`<button type="button" class="conn ${S.conn}" data-action="reconnect" title="Состояние связи с сервером" role="status">${connTxt}</button>` : ''}
    ${run ? html`<div class="cost" title="Стоимость прогона${est ? ` · оценка ${fmtUsd(est.lowUsd, 2)}–${fmtUsd(est.highUsd, 2)}` : ''}">
        <span class="cost-v" data-v="${cost}">${fmtUsd(cost)}</span>${est ? html`<span class="cost-of">/ ≤${fmtUsd(est.highUsd, 2)}</span>` : ''}
        <span class="cost-bar"><i style="width:${Number(S.prevStatus.get('costPct') || 0).toFixed(1)}%" data-w="${pct.toFixed(1)}"></i></span></div>` : ''}
    <div class="target" style="${targetStyle}">${target}</div>
    ${canStop ? html`<button type="button" class="hbtn stop" data-action="stop">⏹ Остановить</button>` : ''}
    ${run ? html`<button type="button" class="hbtn" data-action="new" title="Новая задача"><span class="lbl">+ Новая</span><span class="ic" aria-hidden="true">＋</span></button>` : ''}
    <button type="button" class="hbtn" data-action="archive" title="Архив прогонов"><span class="lbl">Архив</span><span class="ic" aria-hidden="true">🗄</span></button>
    ${isAdmin() ? html`<button type="button" class="hbtn" data-action="cabinet" title="Кабинет администратора"><span class="lbl">Кабинет</span><span class="ic" aria-hidden="true">⚙</span></button>` : ''}
    <button type="button" class="hbtn user" data-action="profile" title="Профиль: ${u?.name || ''}"><span class="u-ini" aria-hidden="true">${initials(u?.name)}</span><span class="lbl">${u?.name || 'Профиль'}</span></button>
    <button type="button" class="hbtn go" data-action="bundle-md" ${arts ? '' : 'disabled'} title="Скачать пакет артефактов (.md)">Пакет</button>
    <button type="button" class="hbtn icon nav-rail" data-action="toggle-rail" aria-label="${th.paneArts}" aria-expanded="${S.railOpen ? 'true' : 'false'}">▤${arts ? html`<b class="badge">${arts}</b>` : ''}</button>`);
  S.prevStatus.set('costPct', pct);
  animateFills(top);
  const cv = top.querySelector('.cost-v');
  if (cv) {
    const prev = Number(S.prevStatus.get('cost') || 0);
    cv.dataset.v = String(prev);
    tweenNumber(cv, cost, (v) => fmtUsd(v));
    S.prevStatus.set('cost', cost);
  }
}

// ── Pipe ─────────────────────────────────────────────────────────────────────
function renderPipe() {
  const pipe = root.querySelector('#pipe');
  const prog = root.querySelector('#prog i');
  if (!pipe) return;
  const ses = S.session;
  const parts = [];
  if (!ses || !ses.run) {
    T().stages.forEach((s, i) => parts.push(html`${i ? html`<span class="parr" aria-hidden="true">›</span>` : ''}<div class="pnode"><span class="pdot"></span>${s}</div>`));
    setHtml(pipe, html`${parts}`);
    if (prog) prog.style.width = '0%';
    return;
  }
  const steps = ses.orderedSteps();
  if (steps.length) {
    steps.forEach((s, i) => {
      const a = agentInfo(s.agent);
      const meta = STEP_STATUS[s.status] || STEP_STATUS.pending;
      const k = 's:' + s.id;
      const changed = S.prevStatus.has(k) && S.prevStatus.get(k) !== s.status && ses.pulseSteps.has(s.id);
      S.prevStatus.set(k, s.status);
      const title = ses.um(s.title || '');
      parts.push(html`${i ? html`<span class="parr" aria-hidden="true">›</span>` : ''}<button type="button" class="pnode ${meta.node} ${changed && !reduced() ? 'fx-pulse' : ''}" data-action="goto-step" data-step="${s.id}" style="--fx-c:${a.color};--c:${a.color}" title="${i + 1}. ${a.name}: ${title} — ${meta.label}">
        <span class="pdot"></span><span class="pn-no">${i + 1}</span><span class="pn-a">${a.short}</span><span class="pn-t">${title}</span></button>`);
    });
    ses.pulseSteps.clear();
  } else {
    const plan = ses.run.plan?.steps || [];
    const removed = ses.latestPlanItem && ses.planIsActive(ses.latestPlanItem) ? ses.latestPlanItem.removed : new Set();
    if (!plan.length) {
      const st = ses.run.status;
      T().stages.forEach((s, i) => parts.push(html`${i ? html`<span class="parr" aria-hidden="true">›</span>` : ''}<div class="pnode ${i === 0 && st === 'planning' ? 'run' : ''}"><span class="pdot"></span>${s}</div>`));
    }
    plan.forEach((s, i) => {
      const a = agentInfo(s.agent);
      parts.push(html`${i ? html`<span class="parr" aria-hidden="true">›</span>` : ''}<div class="pnode plan ${removed.has(s.id) ? 'skip' : ''}" style="--c:${a.color}" title="${i + 1}. ${a.name}: ${ses.um(s.title)}">
        <span class="pdot"></span><span class="pn-no">${i + 1}</span><span class="pn-a">${a.short}</span><span class="pn-t">${ses.um(s.title)}</span></div>`);
    });
  }
  setHtml(pipe, html`${parts}`);
  const p = ses.progress();
  if (prog) prog.style.width = p.pct + '%';
  const cur = pipe.querySelector('.pnode.run,.pnode.rework,.pnode.review');
  if (cur && cur.scrollIntoView) {
    const r = cur.getBoundingClientRect(), pr = pipe.getBoundingClientRect();
    if (r.left < pr.left || r.right > pr.right) pipe.scrollLeft += r.left - pr.left - 40;
  }
}

// ── Rail ─────────────────────────────────────────────────────────────────────
function renderRail() {
  const rail = root.querySelector('#rail');
  if (!rail) return;
  const th = T();
  const ses = S.session;
  const run = ses?.run;
  const p = ses ? ses.progress() : { total: 0, done: 0, running: 0, pending: 0, pct: 0 };
  const arts = ses ? Array.from(ses.artifacts.values()) : [];
  const artList = arts.length
    ? html`${arts.map((a, i) => {
      const s = a.stepId ? ses.steps.get(a.stepId) : null;
      const ai = agentInfo(s?.agent || 'jarvis');
      const isNew = ses.newArts.has(a.id) && !reduced();
      return html`<button type="button" class="art done ${isNew ? 'fx-pop' : ''}" data-action="open-art" data-art="${a.id}" style="--fx-c:${ai.color}" title="${ses.um(a.name)}">
          <span class="art-no">${artNo(i)}</span><span class="art-mk"></span><span class="art-n">${ses.um(a.name)}</span><span class="art-k">${a.kind}${a.version > 1 ? ` v${a.version}` : ''}</span></button>`;
    })}`
    : html`<div class="arts-empty">${run ? 'Артефакты появятся по мере работы агентов' : 'Здесь появятся артефакты прогона'}</div>`;
  if (ses) ses.newArts.clear();
  const artsBlock = html`<div class="paneh"><span class="panet">${th.paneArts}</span><span class="panec">${arts.length}</span></div>
    <div class="arts-pane rail-arts">${artList}</div>
    ${arts.length ? html`<div class="rail-dl"><button type="button" class="art-dl-btn" data-action="bundle-md">⬇ Пакет .md</button><button type="button" class="art-dl-btn" data-action="bundle-zip">🗜 Файлы .zip</button></div>` : ''}`;
  const maskRow = ses && hasState(ses.id)
    ? html`<label class="tgl rail-tgl"><input type="checkbox" data-action="masked" ${store.showMasked ? 'checked' : ''}><span>Показать замаскированное</span></label>` : '';
  const statusTxt = run ? '● ' + runStatusLabel(run.status).toLowerCase() : null;
  const sess = run ? `${th.sessionPrefix}-${run.id.replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase()}` : null;
  const visRow = run && ses.canControl() && run.owner?.id === store.user?.id
    ? html`<div class="crow"><span>Видимость</span><b><button type="button" class="link-btn" data-action="toggle-vis">${run.visibility === 'team' ? 'команда' : 'только я'}</button></b></div>` : '';

  if (store.theme === 'office') {
    const C = 2 * Math.PI * 52, off = C * (1 - p.pct / 100);
    const meta = run ? [['Прогон', sess], ['Шагов', `${p.done} / ${p.total}`], ['Статус', statusTxt]] : th.meta;
    setHtml(rail, html`
      <div class="railh">${th.railH}</div>
      <div class="railsub">${S.focus !== 'all' ? 'Чат · ' + agentInfo(S.focus).name : th.railSub}</div>
      <div class="statcard">
        <div class="donut"><svg width="148" height="148" viewBox="0 0 148 148" aria-hidden="true">
          <circle class="ring-bg" cx="74" cy="74" r="52" fill="none" stroke-width="12"></circle>
          <circle class="ring-fg" cx="74" cy="74" r="52" fill="none" stroke-width="12" stroke-dasharray="${C.toFixed(1)}" stroke-dashoffset="${(S.prevStatus.has('donut') ? S.prevStatus.get('donut') : C).toFixed(1)}" data-off="${off.toFixed(1)}"></circle>
        </svg><div class="pctc"><b>${p.pct}%</b><small>готовность</small></div></div>
        <div class="statlegend">
          <div class="statrow"><span class="sdot" style="background:#1f9d57"></span>Готово<b>${p.done}</b></div>
          <div class="statrow"><span class="sdot" style="background:#e08a1e"></span>В работе<b>${p.running}</b></div>
          <div class="statrow"><span class="sdot" style="background:#9aa6b8"></span>Ожидает<b>${p.pending}</b></div>
        </div>
      </div>
      ${artsBlock}
      <div class="coords">${meta.map((c) => html`<div class="crow"><span>${c[0]}</span><b class="${String(c[1]).startsWith('●') ? 'ok' : ''}">${c[1]}</b></div>`)}${visRow}</div>
      ${maskRow}`);
    S.prevStatus.set('donut', off);
    animateFills(rail);
    return;
  }
  const ids = agentIds();
  const R = 84;
  const seats = ids.map((id, i) => {
    const ang = (-90 + (i * 360) / ids.length) * (Math.PI / 180);
    const x = Math.round(Math.cos(ang) * R), y = Math.round(Math.sin(ang) * R);
    const st = ses ? ses.agentStatus(id) : null;
    const cls = st ? 'seat-' + st : (run ? 'seat-none' : '');
    return html`<div class="seat ${cls}" style="transform:translate(${x}px,${y}px)" title="${agentInfo(id).name}">${avatar(id, ses && ses.speaking.has(id) ? 'speaking' : '')}</div>`;
  });
  const core = store.theme === 'ironman' ? (run ? `${p.pct}%` : th.core) : th.core;
  const cap = run
    ? html`${runStatusLabel(run.status)}${p.total ? html`<br>Принято ${p.done} из ${p.total} ${plural(p.total, 'шага', 'шагов', 'шагов')}` : ''}`
    : (S.focus !== 'all' ? html`Соло-сеанс · <b style="color:${agentInfo(S.focus).color}">${agentInfo(S.focus).name}</b>` : raw(th.railCap));
  const coords = run
    ? [['Сессия', sess], [th.coords[1][0], th.coords[1][1]], ['Стоимость', fmtUsd(run.costUsd)], ['Статус', statusTxt]]
    : th.coords;
  setHtml(rail, html`
    <div class="railh">${th.railH}</div>
    <div class="railsub">${run ? `Прогресс ${p.pct} %` : th.railSub}</div>
    <div class="assembly"><div class="aring"><div class="core">${core}</div>${seats}</div></div>
    <div class="railcap">${cap}</div>
    ${artsBlock}
    <div class="coords">${coords.map((c) => html`<div class="crow"><span>${c[0]}</span><b class="${String(c[1]).startsWith('●') ? 'ok' : ''}">${c[1]}</b></div>`)}${visRow}</div>
    ${maskRow}`);
}

// ── Chat (пусто) ─────────────────────────────────────────────────────────────
function renderChatEmpty() {
  const chat = root && root.querySelector('#chat');
  if (!chat) return;
  const th = T();
  setHtml(chat, html`${chatBackdrop()}
  <div class="stream" id="stream" role="log" aria-live="polite">
    <div class="sep">Milliy 3.0 · Agent Studio v5</div>
    <div class="empty-state">
      <div class="es-ic" aria-hidden="true">🚀</div>
      <div class="es-t">${th.empty}</div>
      <div class="es-s">${th.emptySub}</div>
      ${isViewer() ? html`<div class="es-s warn">У роли «наблюдатель» нет права запускать прогоны — откройте архив, чтобы посмотреть работы команды.</div>`
        : html`<div class="es-sugg">${SUGGEST.map((q) => html`<button type="button" class="sugg" data-action="prompt" data-q="${q}">${q}</button>`)}</div>`}
    </div>
  </div>`);
  renderAll();
}

// ── Dock ─────────────────────────────────────────────────────────────────────
function renderDock(first) {
  const dock = root.querySelector('#dock');
  if (!dock) return;
  const th = T();
  if (first || !dock.querySelector('.dockin')) {
    setHtml(dock, html`<div class="dock-opts" id="dock-opts"></div>
      <div class="dock-sel" id="dock-sel"></div>
      <form class="dockin" id="dock-form" novalidate>
        <label class="sr-only" for="dock-input">Задача для команды</label>
        <button type="button" class="shots-attach" id="shot-btn" data-action="shot-attach" aria-label="Прикрепить скриншот" title="Прикрепить скриншот (можно вставить Ctrl+V или перетащить)">📎</button>
        <input type="file" id="shot-input" accept="image/png,image/jpeg,image/webp,image/*" multiple hidden>
        <textarea class="dock-ta" id="dock-input" rows="1" maxlength="20000" aria-describedby="dock-hint"></textarea>
        <button type="submit" class="send" id="send-btn" aria-label="Отправить задачу">➤</button>
      </form>
      <div class="shots-thumbs" id="dock-shots" aria-label="Прикреплённые скриншоты"></div>
      <div class="mask-preview" id="mask-preview" aria-live="polite"></div>
      <div class="hint" id="dock-hint"></div>`);
  }
  const viewer = isViewer();
  const ta = dock.querySelector('#dock-input');
  ta.placeholder = viewer ? 'Роль «наблюдатель» не может запускать прогоны' : th.dock;
  ta.disabled = viewer || S.sending;
  dock.querySelector('#send-btn').disabled = viewer || S.sending || S.shotBusy;
  const shotBtn = dock.querySelector('#shot-btn');
  shotBtn.hidden = viewer || !window.Shots || S.shotsAllowed === false;
  shotBtn.disabled = S.sending || S.shotBusy || S.shots.length >= (window.Shots ? window.Shots.MAX_COUNT : 0);
  renderShots();
  const hint = dock.querySelector('#dock-hint');
  setHtml(hint, html`<span>${th.hint}</span><span class="hint-mask">🔒 Номера карт, телефоны, ПИНФЛ, паспорта, счета, email и секреты маскируются до отправки; на скриншотах они закрашиваются на вашем устройстве</span>`);
  const opts = dock.querySelector('#dock-opts');
  if (viewer) { setHtml(opts, html``); setHtml(dock.querySelector('#dock-sel'), html``); return; }
  const seg = (name, cur, map) => html`<div class="seg" role="radiogroup" aria-label="${name}"><span class="sel-label">${name}</span>${Object.entries(map).map(([k, l]) => html`<button type="button" role="radio" class="seg-btn ${cur === k ? 'on' : ''}" aria-checked="${cur === k ? 'true' : 'false'}" data-action="opt" data-opt="${name}" data-v="${k}">${l}</button>`)}</div>`;
  setHtml(opts, html`${seg('Режим', S.mode, MODE_LABEL)}${seg('Глубина', S.depth, DEPTH_LABEL)}${seg('Видимость', S.visibility, VIS_LABEL)}`);
  const sel = dock.querySelector('#dock-sel');
  if (S.mode === 'auto') { setHtml(sel, html``); return; }
  const ids = agentIds().filter((id) => id !== 'jarvis');
  const chips = ids.map((id) => {
    const a = agentInfo(id);
    const on = S.mode === 'manual' ? S.picked.has(id) : S.single === id;
    return html`<button type="button" class="sel-chip ${on ? 'on' : ''}" style="--c:${a.color}" data-action="pick" data-id="${id}" role="${S.mode === 'single' ? 'radio' : 'checkbox'}" aria-checked="${on ? 'true' : 'false'}" title="${a.name} · ${a.sub}"><span class="dot"></span>${a.short} · ${a.name}</button>`;
  });
  setHtml(sel, html`<div class="selectors" role="${S.mode === 'single' ? 'radiogroup' : 'group'}" aria-label="Агенты"><span class="sel-label">${S.mode === 'single' ? 'Агент' : 'Агенты'}</span>
    <div class="sel-chips">${chips}</div>
    ${S.mode === 'manual' ? html`<button type="button" class="sel-toggle" data-action="pick-all">все</button>` : ''}</div>`);
}

const updateMaskPreview = debounce(() => {
  if (!root) return;
  const box = root.querySelector('#mask-preview');
  const ta = root.querySelector('#dock-input');
  if (!box || !ta) return;
  const text = ta.value;
  if (!text.trim()) { setHtml(box, html``); return; }
  if (!maskAvailable()) { setHtml(box, html`<span class="mask-chip warn">⚠ Модуль маскирования не загружен — отправка заблокирована</span>`); return; }
  let r;
  try { r = maskText(text); } catch { r = null; }
  if (!r || !r.found.length) { setHtml(box, html``); return; }
  const sum = (r.summary || `Замаскировано: ${r.found.length}`).replace(/^Замаскировано/, 'Будет замаскировано');
  setHtml(box, html`<details class="mask-chip"><summary>🔒 ${sum}</summary><ul class="mask-list">${r.found.map((f) => html`<li><span class="mk-t">${f.type || 'значение'}</span><span class="mk-v">${f.value}</span>${f.token ? html`<span class="mk-k">→ ${f.token}</span>` : ''}</li>`)}</ul>
    <p class="fld-h">Список виден только вам. На сервер уйдут токены вместо значений.</p></details>`);
}, 250);

// ── Скриншоты ────────────────────────────────────────────────────────────────
function renderShots() {
  const box = root && root.querySelector('#dock-shots');
  if (!box) return;
  setHtml(box, html`${S.shots.map((sh, i) => html`<div class="shots-thumb"><img src="${sh.url}" alt="Скриншот ${i + 1}, данные закрашены">
    <button type="button" class="shots-x" data-action="shot-remove" data-i="${i}" aria-label="Убрать скриншот ${i + 1}">×</button></div>`)}`);
}
async function addShots(files) {
  if (!window.Shots || isViewer() || S.sending) return;
  const room = window.Shots.MAX_COUNT - S.shots.length;
  if (room <= 0) { toast(`К задаче можно приложить не больше ${window.Shots.MAX_COUNT} скриншотов.`, 'warn'); return; }
  if (files.length > room) toast(`Возьму первые ${room} — больше ${window.Shots.MAX_COUNT} скриншотов приложить нельзя.`, 'warn');
  S.shotBusy = true;
  renderDock(false);
  const epoch = window.Shots.generation(); // сменится при выходе — оставшиеся файлы не открываем
  try {
    for (const f of files.slice(0, room)) {
      if (window.Shots.generation() !== epoch) return;
      let r = null;
      try { r = await window.Shots.edit(f); } catch (e) { toast('Скриншот не открылся: ' + e.message, 'error'); }
      if (!root || window.Shots.generation() !== epoch) { if (r) URL.revokeObjectURL(r.url); return; }
      if (r) S.shots.push(r);
    }
  } finally {
    S.shotBusy = false;
    if (root) renderDock(false);
  }
}
function clearShots() {
  S.shots.forEach((sh) => URL.revokeObjectURL(sh.url));
  S.shots = [];
}
/** Выход или истёкшая сессия: закрыть редактор и забыть прикреплённые скриншоты (общий компьютер). */
export function forgetShots() {
  if (window.Shots) window.Shots.closeAll();
  clearShots();
  if (root) renderDock(false);
}
function onPaste(e) {
  if (!e.target.closest('#dock-form') || !window.Shots) return;
  const files = window.Shots.filesFromClipboard(e);
  if (!files.length) return;
  e.preventDefault();
  addShots(files);
}
// Файл можно бросить в любое место студии — он попадёт в поле задачи (подсвечивается).
function hasFiles(e) { return !!(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')); }
function onDragOver(e) {
  if (!hasFiles(e)) return;
  e.preventDefault(); // иначе браузер откроет файл вместо студии
  const f = root && root.querySelector('#dock');
  if (!f || !window.Shots || isViewer() || S.sending || S.shotsAllowed === false) { e.dataTransfer.dropEffect = 'none'; return; }
  e.dataTransfer.dropEffect = 'copy';
  f.classList.add('shots-drop');
}
function onDragLeave(e) {
  const app = root && root.querySelector('#studio');
  const f = root && root.querySelector('#dock');
  if (f && app && !app.contains(e.relatedTarget)) f.classList.remove('shots-drop');
}
function onDrop(e) {
  if (!hasFiles(e)) return;
  e.preventDefault();
  const f = root && root.querySelector('#dock');
  if (f) f.classList.remove('shots-drop');
  if (!f || !window.Shots || isViewer() || S.sending || S.shotsAllowed === false) return;
  const files = window.Shots.filesFromDrop(e);
  if (files.length) addShots(files);
  else toast('Перетащите изображение (PNG, JPEG).', 'warn');
}

async function send() {
  if (S.sending || isViewer()) return;
  const ta = root.querySelector('#dock-input');
  const text = ta.value.trim();
  if (text.length < 5) { toast('Опишите задачу подробнее (минимум 5 символов).', 'warn'); ta.focus(); return; }
  if (!maskAvailable()) { toast('Модуль маскирования не загружен — отправка невозможна. Обновите страницу.', 'error'); return; }
  if (S.mode === 'manual' && !S.picked.size) { toast('Выберите хотя бы одного агента.', 'warn'); return; }
  if (S.mode === 'single' && !S.single) { toast('Выберите агента.', 'warn'); return; }
  let r;
  try { r = maskText(text); } catch (e) { toast('Ошибка маскирования: ' + e.message, 'error'); return; }
  savePending(r.state);
  if (S.shotBusy) { toast('Дождитесь, пока скриншот будет закрашен и прикреплён.', 'warn'); return; }
  const body = { task: r.text, mode: S.mode, depth: S.depth, visibility: S.visibility };
  if (S.shots.length) body.images = S.shots.map((sh) => ({ mediaType: sh.mediaType, data: sh.data, redaction: sh.redaction }));
  if (S.mode === 'manual') body.agents = Array.from(S.picked);
  if (S.mode === 'single') body.agent = S.single;
  S.sending = true;
  renderDock(false);
  Sound.play('team');
  try {
    const res = await post('/api/runs', body);
    const run = res.run;
    commitPending(run.id, r.state);
    foundByRun.set(run.id, { items: r.found, summary: r.summary, userId: store.user?.id });
    ta.value = '';
    ta.style.height = 'auto';
    clearShots();
    setHtml(root.querySelector('#mask-preview'), html``);
    ctx.go('#run=' + run.id);
  } catch (e) {
    if (e.code === 'budget_exceeded') toast(e.message, 'error', 9000);
    else showError(e, 'Не удалось создать прогон');
  } finally {
    S.sending = false;
    if (root) renderDock(false);
  }
}

// ── События ──────────────────────────────────────────────────────────────────
function onClick(e) {
  const b = e.target.closest('[data-action]');
  if (!b || !root.contains(b)) return;
  const a = b.dataset.action;
  const ses = S.session;
  switch (a) {
    case 'shot-attach': {
      const inp = root.querySelector('#shot-input');
      if (inp) inp.click();
      break;
    }
    case 'shot-remove': {
      const i = Number(b.dataset.i);
      const sh = S.shots[i];
      if (sh) { URL.revokeObjectURL(sh.url); S.shots.splice(i, 1); renderDock(false); root.querySelector('#dock-input')?.focus(); }
      break;
    }
    case 'focus': {
      const id = b.dataset.id;
      if (id !== S.focus) Sound.play(id === 'all' ? 'team' : 'switch');
      S.focus = id;
      if (!isViewer()) {
        if (id === 'all' || id === 'jarvis') { S.mode = 'auto'; }
        else { S.mode = 'single'; S.single = id; }
      }
      closeDrawers();
      renderAll();
      break;
    }
    case 'opt': {
      const v = b.dataset.v;
      if (b.dataset.opt === 'Режим') {
        S.mode = v;
        if (v === 'single' && !S.single) S.single = S.focus !== 'all' && S.focus !== 'jarvis' ? S.focus : 'ba';
        if (v !== 'single' && S.focus !== 'all') S.focus = 'all';
        if (v === 'single') S.focus = S.single;
      } else if (b.dataset.opt === 'Глубина') S.depth = v;
      else S.visibility = v;
      Sound.play('switch');
      renderAll();
      break;
    }
    case 'pick': {
      const id = b.dataset.id;
      if (S.mode === 'single') { S.single = id; S.focus = id; }
      else if (S.picked.has(id)) S.picked.delete(id); else S.picked.add(id);
      Sound.play('switch');
      renderAll();
      break;
    }
    case 'pick-all':
      agentIds().filter((id) => id !== 'jarvis').forEach((id) => S.picked.add(id));
      renderAll();
      break;
    case 'prompt': {
      const ta = root.querySelector('#dock-input');
      ta.value = b.dataset.q;
      ta.focus();
      autosize(ta);
      updateMaskPreview();
      break;
    }
    case 'new': ctx.go('#studio'); break;
    case 'archive': openArchive({ go: ctx.go }); break;
    case 'cabinet': ctx.go('#cabinet/users'); break;
    case 'profile': ctx.go('#profile'); break;
    case 'stop': ses && ses.stop(); break;
    case 'reconnect': ses && ses.connect(); break;
    case 'bundle-md': ses && downloadBundleMd(ses.id); break;
    case 'bundle-zip': ses && downloadBundleZip(ses.id); break;
    case 'bundle-copy': ses && copyBundle(ses.id); break;
    case 'open-art': {
      if (!ses) break;
      const art = ses.artifacts.get(b.dataset.art);
      if (!art) break;
      const step = art.stepId ? ses.steps.get(art.stepId) : null;
      openArtifactViewer(ses.id, { ...art, agent: step?.agent });
      break;
    }
    case 'goto-step': {
      const el = root.querySelector(`.step-msg[data-step="${CSS.escape(b.dataset.step)}"]`);
      if (el) {
        const all = root.querySelectorAll(`.step-msg[data-step="${CSS.escape(b.dataset.step)}"]`);
        const last = all[all.length - 1];
        last.scrollIntoView({ behavior: reduced() ? 'auto' : 'smooth', block: 'start' });
        fx(last.querySelector('.bub'), 'fx-flash', last.style.getPropertyValue('--c'));
      }
      break;
    }
    case 'rerun': ses && ses.rerun(b.dataset.step); break;
    case 'plan-toggle': ses && ses.togglePlanStep(b.dataset.plan, b.dataset.step); break;
    case 'plan-approve': ses && ses.approve(b.dataset.plan); break;
    case 'plan-change': ses && ses.openFeedback(b.dataset.plan, !ses.planItem(b.dataset.plan)?.fbOpen); break;
    case 'plan-fb-cancel': ses && ses.openFeedback(b.dataset.plan, false); break;
    case 'plan-reject': ses && ses.reject(b.dataset.plan); break;
    case 'toggle-vis': toggleVisibility(); break;
    case 'toggle-side': S.sideOpen = !S.sideOpen; S.railOpen = false; applyDrawers(); break;
    case 'toggle-rail': S.railOpen = !S.railOpen; S.sideOpen = false; applyDrawers(); break;
    case 'close-drawers': closeDrawers(); break;
    default:
  }
}

function onChange(e) {
  if (e.target.matches('[data-action="masked"]')) setShowMasked(e.target.checked);
  if (e.target.id === 'shot-input') {
    const files = Array.from(e.target.files || []).filter((f) => window.Shots && window.Shots.isImage(f));
    e.target.value = '';
    if (files.length) addShots(files);
  }
}

function onSubmit(e) {
  const f = e.target;
  if (f.id === 'dock-form') { e.preventDefault(); send(); return; }
  if (f.classList.contains('plan-fb')) {
    e.preventDefault();
    S.session && S.session.replan(f.dataset.plan, f.fb.value);
  }
}

function onInput(e) {
  const t = e.target;
  if (t.id === 'dock-input') { autosize(t); updateMaskPreview(); return; }
  if (t.name === 'fb' && t.dataset.plan && S.session) {
    const it = S.session.planItem(t.dataset.plan);
    if (it) it.fbText = t.value;
  }
}

function onKeydown(e) {
  if (e.target.id === 'dock-input' && e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
  if (e.key === 'Escape' && (S.sideOpen || S.railOpen)) closeDrawers();
}

/** Плавное заполнение: элемент рисуется со старым значением, затем получает новое (transition). */
function animateFills(container) {
  container.querySelectorAll('[data-w]').forEach((el) => {
    el.getBoundingClientRect();
    el.style.width = el.dataset.w + '%';
  });
  container.querySelectorAll('[data-off]').forEach((el) => {
    el.getBoundingClientRect();
    el.style.strokeDashoffset = el.dataset.off;
  });
}

function autosize(ta) {
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 140) + 'px';
}

function applyDrawers() {
  const app = root.querySelector('#studio');
  app.classList.toggle('side-open', S.sideOpen);
  app.classList.toggle('rail-open', S.railOpen);
  renderTop();
  Sound.play('switch');
}

function closeDrawers() {
  if (!S.sideOpen && !S.railOpen) return;
  S.sideOpen = false;
  S.railOpen = false;
  applyDrawers();
}

async function toggleVisibility() {
  const ses = S.session;
  if (!ses) return;
  const next = ses.run.visibility === 'team' ? 'private' : 'team';
  try {
    const { patch } = await import('../api.js');
    const r = await patch(`/api/runs/${encodeURIComponent(ses.id)}`, { visibility: next });
    if (r.run) Object.assign(ses.run, r.run); else ses.run.visibility = next;
    toast(next === 'team' ? 'Прогон виден команде.' : 'Прогон виден только вам.', 'ok');
    renderAll();
  } catch (e) { showError(e, 'Не удалось изменить видимость'); }
}
