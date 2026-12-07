// Кабинет администратора: пользователи, приглашения, расходы, журнал аудита, скиллы агентов, настройки.
import { html, setHtml, fmtDate, fmtUsd, copyText, plural } from '../util.js';
import { get, post, patch, put, del } from '../api.js';
import { store } from '../state.js';
import { agentInfo } from '../themes.js';
import { toast, showError, confirmDialog } from '../ui.js';
import { Sound } from '../sound.js';
import { stagger } from '../motion.js';

const TABS = [
  ['users', 'Пользователи'],
  ['invites', 'Приглашения'],
  ['usage', 'Расходы'],
  ['audit', 'Журнал аудита'],
  ['skills', 'Скиллы агентов'],
  ['settings', 'Настройки'],
];
const ROLES = [['admin', 'Администратор'], ['member', 'Участник'], ['viewer', 'Наблюдатель']];
const STATUSES = [['active', 'Активен'], ['disabled', 'Отключён']];

let root, ctx, tab, alive, skillDirty = false;

export function mountCabinet(r, params, c) {
  root = r;
  ctx = c;
  alive = true;
  tab = TABS.some(([k]) => k === params.tab) ? params.tab : 'users';
  setHtml(root, html`<div class="page view-in" id="cabinet">
    <header class="page-top">
      <button type="button" class="hbtn" data-action="back">← Студия</button>
      <div class="tb-txt"><h1 class="tb-t">Кабинет администратора</h1><div class="tb-s">Пользователи, доступ, бюджеты и скиллы агентов · изменения подтверждаются биометрией или паролем</div></div>
    </header>
    <div class="rule"></div>
    <nav class="tabs" role="tablist" aria-label="Разделы кабинета" id="cab-tabs"></nav>
    <section class="page-body" id="cab-body" role="tabpanel" aria-labelledby="tab-${tab}" tabindex="-1"></section>
  </div>`);
  const page = root.querySelector('#cabinet');
  page.addEventListener('click', onClick);
  page.addEventListener('submit', onSubmit);
  page.addEventListener('input', onInput);
  page.addEventListener('keydown', onTabKey);
  renderTabs();
  loadTab();
  return {
    unmount() { alive = false; root = null; lastLink = null; },
    update(p) {
      const t = TABS.some(([k]) => k === p.tab) ? p.tab : 'users';
      if (t === tab) return;
      tab = t;
      renderTabs();
      loadTab();
    },
  };
}

function renderTabs() {
  setHtml(root.querySelector('#cab-tabs'), html`${TABS.map(([k, l]) => html`<a role="tab" class="tab ${k === tab ? 'on' : ''}" id="tab-${k}" href="#cabinet/${k}" aria-selected="${k === tab ? 'true' : 'false'}" tabindex="${k === tab ? '0' : '-1'}">${l}</a>`)}`);
  root.querySelector('#cab-body').setAttribute('aria-labelledby', 'tab-' + tab);
}

function onTabKey(e) {
  const t = e.target.closest('.tab');
  if (!t || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
  e.preventDefault();
  const i = TABS.findIndex(([k]) => k === tab);
  const n = TABS[(i + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length][0];
  ctx.go('#cabinet/' + n);
  requestAnimationFrame(() => root && root.querySelector('#tab-' + n)?.focus());
}

const body = () => root && root.querySelector('#cab-body');
const loading = () => setHtml(body(), html`<div class="arch-empty">Загрузка…</div>`);
const failed = (e) => setHtml(body(), html`<div class="arch-empty err">${e.message}<button type="button" class="arch-load-btn" data-action="reload">Повторить</button></div>`);

async function loadTab() {
  skillDirty = false;
  lastLink = null; // ссылка-приглашение показывается один раз
  loading();
  try {
    if (tab === 'users') await tabUsers();
    else if (tab === 'invites') await tabInvites();
    else if (tab === 'usage') await tabUsage();
    else if (tab === 'audit') await tabAudit();
    else if (tab === 'skills') await tabSkills();
    else if (tab === 'settings') await tabSettings();
  } catch (e) { if (alive) failed(e); }
}

function bar(v, max, plain = false) {
  const pct = max > 0 ? Math.min(100, (v / max) * 100) : 0;
  const cls = plain ? '' : pct >= 100 ? 'over' : pct >= 80 ? 'warn' : '';
  return html`<span class="bar ${cls}"><i style="width:${pct.toFixed(1)}%"></i></span>`;
}

// ── Пользователи ─────────────────────────────────────────────────────────────
let users = [];
async function tabUsers() {
  const r = await get('/api/admin/users');
  if (!alive || tab !== 'users') return;
  users = r.users || [];
  renderUsers();
}
function renderUsers() {
  const me = store.user?.id;
  setHtml(body(), html`<div class="card">
    <div class="card-h"><h2>Пользователи</h2><span class="muted">${users.length}</span><span class="sp"></span><a class="btn ghost sm" href="#cabinet/invites">+ Пригласить</a></div>
    <div class="tbl-wrap"><table class="dtable">
      <thead><tr><th scope="col">Пользователь</th><th scope="col">Роль</th><th scope="col">Статус</th><th scope="col">Бюджет / мес, $</th><th scope="col">Потрачено</th><th scope="col">Вход</th><th scope="col"><span class="sr-only">Действия</span></th></tr></thead>
      <tbody>${users.map((u) => html`<tr data-uid="${u.id}">
        <td><div class="u-name">${u.name}${u.id === me ? html` <span class="muted">(вы)</span>` : ''}</div><div class="u-mail">${u.email}</div>
          <div class="u-flags">${u.hasPasskey ? html`<span class="flag">passkey</span>` : ''}${u.telegramLinked ? html`<span class="flag">telegram</span>` : ''}</div></td>
        <td><label class="sr-only" for="r-${u.id}">Роль</label><select class="inp sm" id="r-${u.id}" data-f="role">${ROLES.map(([k, l]) => html`<option value="${k}" ${u.role === k ? 'selected' : ''}>${l}</option>`)}</select></td>
        <td><label class="sr-only" for="s-${u.id}">Статус</label><select class="inp sm" id="s-${u.id}" data-f="status">${STATUSES.map(([k, l]) => html`<option value="${k}" ${u.status === k ? 'selected' : ''}>${l}</option>`)}</select></td>
        <td><label class="sr-only" for="b-${u.id}">Месячный бюджет, $</label><input class="inp sm num" id="b-${u.id}" type="number" min="0" step="1" inputmode="decimal" data-f="monthlyBudgetUsd" value="${u.monthlyBudgetUsd ?? ''}"></td>
        <td class="spent"><div>${fmtUsd(u.spentThisMonthUsd, 2)}</div>${bar(u.spentThisMonthUsd || 0, u.monthlyBudgetUsd || 0)}</td>
        <td class="muted nowrap">${fmtDate(u.lastLoginAt)}</td>
        <td><button type="button" class="btn primary sm" data-action="save-user" data-id="${u.id}" disabled>Сохранить</button></td>
      </tr>`)}</tbody></table></div>
    ${users.length ? '' : html`<div class="arch-empty">Пользователей нет</div>`}
  </div>`);
}

async function saveUser(id) {
  const row = root.querySelector(`tr[data-uid="${CSS.escape(id)}"]`);
  const u = users.find((x) => x.id === id);
  if (!row || !u) return;
  const ch = {};
  const role = row.querySelector('[data-f="role"]').value;
  const status = row.querySelector('[data-f="status"]').value;
  const budget = row.querySelector('[data-f="monthlyBudgetUsd"]').value;
  if (role !== u.role) ch.role = role;
  if (status !== u.status) ch.status = status;
  if (budget !== '' && Number(budget) !== Number(u.monthlyBudgetUsd)) {
    if (!(Number(budget) >= 0)) { toast('Бюджет должен быть неотрицательным числом.', 'warn'); return; }
    ch.monthlyBudgetUsd = Number(budget);
  }
  if (!Object.keys(ch).length) return;
  if (id === store.user?.id && (ch.role && ch.role !== 'admin' || ch.status === 'disabled')) {
    const ok = await confirmDialog({ title: 'Изменить собственный доступ?', text: 'Вы можете потерять доступ к кабинету администратора.', ok: 'Изменить', danger: true });
    if (!ok) return;
  }
  const btn = row.querySelector('[data-action="save-user"]');
  btn.disabled = true;
  try {
    const r = await patch('/api/admin/users/' + encodeURIComponent(id), ch);
    Object.assign(u, r.user || ch);
    toast(`Сохранено: ${u.name}`, 'ok');
    Sound.play('accept');
    renderUsers();
  } catch (e) { btn.disabled = false; showError(e, 'Не удалось сохранить'); }
}

// ── Приглашения ──────────────────────────────────────────────────────────────
let invites = [];
let lastLink = null;
async function tabInvites() {
  const r = await get('/api/admin/invites');
  if (!alive || tab !== 'invites') return;
  invites = r.invites || [];
  renderInvites();
}
function inviteState(i) {
  if (i.usedAt) return ['used', 'Использовано ' + fmtDate(i.usedAt)];
  if (i.expiresAt && Date.parse(i.expiresAt) < Date.now()) return ['expired', 'Истекло'];
  return ['active', 'Активно до ' + fmtDate(i.expiresAt)];
}
function renderInvites() {
  setHtml(body(), html`<div class="grid2">
    <div class="card">
      <div class="card-h"><h2>Новое приглашение</h2></div>
      <form class="form" id="inv-form" novalidate>
        <label class="fld"><span class="fld-l">Email</span><input class="inp" type="email" name="email" required autocomplete="off" inputmode="email"></label>
        <div class="fld-row">
          <label class="fld"><span class="fld-l">Роль</span><select class="inp" name="role">${ROLES.map(([k, l]) => html`<option value="${k}" ${k === 'member' ? 'selected' : ''}>${l}</option>`)}</select></label>
          <label class="fld"><span class="fld-l">Бюджет / мес, $</span><input class="inp" type="number" name="budget" min="0" step="1" placeholder="по умолчанию" inputmode="decimal"></label>
        </div>
        <p class="form-err" role="alert" aria-live="assertive"></p>
        <button type="submit" class="btn primary">Создать ссылку-приглашение</button>
      </form>
      <div id="inv-link" aria-live="polite">${lastLink ? linkBox(lastLink) : ''}</div>
    </div>
    <div class="card">
      <div class="card-h"><h2>Приглашения</h2><span class="muted">${invites.length}</span></div>
      ${invites.length ? html`<ul class="list">${invites.map((i) => {
        const [k, l] = inviteState(i);
        return html`<li class="li"><div class="li-main"><div class="u-name">${i.email}</div>
          <div class="u-mail">${(ROLES.find(([r]) => r === i.role) || [0, i.role])[1]} · создано ${fmtDate(i.createdAt)}${i.createdBy ? ` · ${typeof i.createdBy === 'object' ? i.createdBy.name : i.createdBy}` : ''}</div></div>
          <span class="pill ${k}">${l}</span>
          ${k === 'active' ? html`<button type="button" class="btn danger sm" data-action="revoke" data-id="${i.id}">Отозвать</button>` : ''}</li>`;
      })}</ul>` : html`<div class="arch-empty">Приглашений пока нет</div>`}
    </div></div>`);
}
function linkBox(l) {
  return html`<div class="link-once">
    <div class="lo-warn">⚠ Ссылка показывается один раз. Скопируйте её и передайте лично (не в общих чатах). Срок действия — 72 часа.</div>
    <div class="lo-row"><label class="sr-only" for="lo-inp">Ссылка-приглашение</label><input class="inp mono" id="lo-inp" readonly value="${l}"><button type="button" class="btn primary" data-action="copy-link">Скопировать</button></div>
  </div>`;
}
async function createInvite(form) {
  const email = form.email.value.trim();
  const role = form.role.value;
  const budget = form.budget.value;
  const err = form.querySelector('.form-err');
  err.textContent = '';
  if (!/^\S+@\S+\.\S+$/.test(email)) { err.textContent = 'Укажите корректный email.'; form.email.focus(); return; }
  const body = { email, role };
  if (budget !== '') body.monthlyBudgetUsd = Number(budget);
  const btn = form.querySelector('button[type="submit"]');
  btn.disabled = true;
  try {
    const r = await post('/api/admin/invites', body);
    lastLink = r.link;
    Sound.play('artifact');
    await tabInvites();
    const inp = root.querySelector('#lo-inp');
    inp && inp.select();
  } catch (e) { err.textContent = e.message; btn.disabled = false; Sound.play('error'); }
}

// ── Расходы ──────────────────────────────────────────────────────────────────
let usageMonth = new Date().toISOString().slice(0, 7);
async function tabUsage() {
  const r = await get('/api/admin/usage?month=' + encodeURIComponent(usageMonth));
  if (!alive || tab !== 'usage') return;
  const byUser = (r.byUser || []).slice().sort((a, b) => b.costUsd - a.costUsd);
  const byModel = (r.byModel || []).slice().sort((a, b) => b.costUsd - a.costUsd);
  const maxU = Math.max(0, ...byUser.map((x) => x.costUsd));
  const maxM = Math.max(0, ...byModel.map((x) => x.costUsd));
  const tok = (n) => (Number(n) || 0).toLocaleString('ru');
  setHtml(body(), html`<div class="card">
      <div class="card-h"><h2>Расходы</h2><span class="sp"></span>
        <label class="fld inline"><span class="fld-l">Месяц</span><input class="inp sm" type="month" id="usage-month" value="${usageMonth}"></label></div>
      <div class="kpi"><div class="kpi-v">${fmtUsd(r.totalUsd, 2)}</div><div class="kpi-l">итого за ${r.month || usageMonth}</div></div>
    </div>
    <div class="grid2">
      <div class="card"><div class="card-h"><h2>По пользователям</h2></div>
        ${byUser.length ? html`<ul class="bars">${byUser.map((x) => html`<li class="bar-row"><span class="br-l">${x.name}</span>${bar(x.costUsd, maxU, true)}<span class="br-v">${fmtUsd(x.costUsd, 2)}</span><span class="br-s">${x.runs} ${plural(x.runs, 'прогон', 'прогона', 'прогонов')}</span></li>`)}</ul>` : html`<div class="arch-empty">Нет расходов за месяц</div>`}
      </div>
      <div class="card"><div class="card-h"><h2>По моделям</h2></div>
        ${byModel.length ? html`<ul class="bars">${byModel.map((x) => html`<li class="bar-row"><span class="br-l mono">${x.model}</span>${bar(x.costUsd, maxM, true)}<span class="br-v">${fmtUsd(x.costUsd, 2)}</span><span class="br-s">вх ${tok(x.tokensIn)} · вых ${tok(x.tokensOut)}</span></li>`)}</ul>` : html`<div class="arch-empty">Нет данных</div>`}
      </div>
    </div>`);
  stagger(body().querySelector('.bars'));
}

// ── Журнал аудита ────────────────────────────────────────────────────────────
let audit = [];
let auditEnd = false;
async function tabAudit(more = false) {
  const before = more && audit.length ? audit[audit.length - 1].id : null;
  const r = await get('/api/admin/audit?limit=100' + (before != null ? '&before=' + encodeURIComponent(before) : ''));
  if (!alive || tab !== 'audit') return;
  const items = r.items || [];
  audit = more ? audit.concat(items) : items;
  auditEnd = items.length < 100;
  const det = (d) => {
    if (d == null || d === '') return '';
    if (typeof d === 'string') return d;
    try { return JSON.stringify(d); } catch { return ''; }
  };
  const who = (u) => (u && typeof u === 'object' ? (u.name || u.email || u.id) : (u || 'система'));
  setHtml(body(), html`<div class="card">
    <div class="card-h"><h2>Журнал аудита</h2><span class="muted">${audit.length}</span></div>
    ${audit.length ? html`<ol class="audit">${audit.map((a) => html`<li class="au">
        <span class="au-ts">${fmtDate(a.ts)}</span><span class="au-who">${who(a.user)}</span><span class="au-act">${a.action}</span>
        <span class="au-tg">${a.target || ''}</span>${det(a.details) ? html`<span class="au-det">${det(a.details).slice(0, 300)}</span>` : ''}<span class="au-ip">${a.ip || ''}</span></li>`)}</ol>
      ${auditEnd ? html`<p class="muted center">Это все записи.</p>` : html`<div class="center"><button type="button" class="btn ghost" data-action="audit-more">Показать ещё</button></div>`}`
      : html`<div class="arch-empty">Журнал пуст</div>`}
  </div>`);
}

// ── Скиллы ───────────────────────────────────────────────────────────────────
let skills = [];
let skillOpen = null;
async function tabSkills() {
  const r = await get('/api/admin/skills');
  if (!alive || tab !== 'skills') return;
  skills = r.skills || [];
  renderSkills();
  if (skillOpen) openSkill(skillOpen.agent, true);
}
const SRC = { db: 'изменён в студии', bundle: 'пакет skills.enc', builtin: 'встроенный' };
function renderSkills() {
  setHtml(body(), html`<div class="grid-sk">
    <div class="card sk-list"><div class="card-h"><h2>Скиллы агентов</h2></div>
      <ul class="list">${skills.map((s) => {
        const a = agentInfo(s.agent);
        return html`<li><button type="button" class="li li-btn ${skillOpen?.agent === s.agent ? 'on' : ''}" data-action="skill" data-agent="${s.agent}" style="--c:${a.color}">
          <span class="li-dot"></span><span class="li-main"><span class="u-name">${a.name}</span><span class="u-mail">${s.name || s.agent} · v${s.version ?? '—'} · ${SRC[s.source] || s.source} · ${Math.round((s.bytes || 0) / 102.4) / 10} КБ</span></span></button></li>`;
      })}</ul></div>
    <div class="card sk-edit" id="sk-edit">${skillOpen ? '' : html`<div class="arch-empty">← Выберите агента, чтобы посмотреть или изменить SKILL.md</div>`}</div>
  </div>`);
}
async function openSkill(agent, keep) {
  if (skillDirty && !keep) {
    const ok = await confirmDialog({ title: 'Несохранённые изменения', text: 'Изменения в текущем скилле будут потеряны.', ok: 'Продолжить', danger: true });
    if (!ok) return;
  }
  skillDirty = false;
  const box = root.querySelector('#sk-edit');
  setHtml(box, html`<div class="arch-empty">Загрузка…</div>`);
  root.querySelectorAll('[data-action="skill"]').forEach((b) => b.classList.toggle('on', b.dataset.agent === agent));
  try {
    const r = await get('/api/admin/skills/' + encodeURIComponent(agent));
    skillOpen = r;
    const a = agentInfo(agent);
    setHtml(box, html`<form class="form sk-form" id="sk-form">
      <div class="card-h"><h2 style="color:${a.color}">${a.name}</h2><span class="muted">SKILL.md · v${r.version ?? '—'} · ${SRC[r.source] || r.source}</span></div>
      <label class="fld"><span class="fld-l">Содержимое SKILL.md</span>
        <textarea class="inp mono sk-ta" name="content" spellcheck="false" rows="22">${r.content || ''}</textarea></label>
      <p class="fld-h">Изменения применяются к следующим шагам агента. Сохранение подтверждается биометрией или паролем.</p>
      <div class="m-actions"><span class="sk-state muted" aria-live="polite"></span><button type="submit" class="btn primary">Сохранить</button></div>
    </form>`);
  } catch (e) { setHtml(box, html`<div class="arch-empty err">${e.message}</div>`); }
}
async function saveSkill(form) {
  if (!skillOpen) return;
  const btn = form.querySelector('button[type="submit"]');
  btn.disabled = true;
  try {
    const r = await put('/api/admin/skills/' + encodeURIComponent(skillOpen.agent), { content: form.content.value });
    skillDirty = false;
    skillOpen.version = r.version;
    form.querySelector('.sk-state').textContent = `Сохранено, версия ${r.version}`;
    toast('Скилл сохранён.', 'ok');
    Sound.play('accept');
    const s = skills.find((x) => x.agent === skillOpen.agent);
    if (s) { s.version = r.version; s.source = 'db'; }
  } catch (e) { showError(e, 'Не удалось сохранить скилл'); }
  finally { btn.disabled = false; }
}

// ── Настройки ────────────────────────────────────────────────────────────────
async function tabSettings() {
  const r = await get('/api/admin/settings');
  if (!alive || tab !== 'settings') return;
  setHtml(body(), html`<div class="card narrow">
    <div class="card-h"><h2>Настройки</h2></div>
    <form class="form" id="set-form" novalidate>
      <label class="fld"><span class="fld-l">Общий месячный бюджет студии, $</span>
        <input class="inp" type="number" name="global" min="0" step="1" inputmode="decimal" value="${r.globalMonthlyBudgetUsd ?? ''}" placeholder="без ограничения" aria-describedby="g-h"></label>
      <p class="fld-h" id="g-h">Пусто — общий лимит студии не задан (действуют только личные бюджеты).</p>
      <label class="fld"><span class="fld-l">Бюджет нового пользователя по умолчанию, $ / мес</span>
        <input class="inp" type="number" name="def" min="0" step="1" inputmode="decimal" value="${r.defaultUserBudgetUsd ?? ''}" required></label>
      <fieldset class="fld" style="border:0;padding:0;margin:0"><legend class="fld-l">Скриншоты к задачам</legend>
        <label class="tgl"><input type="checkbox" name="shots" ${r.screenshotsEnabled ? 'checked' : ''}><span>Разрешить прикреплять скриншоты</span></label>
        <label class="tgl"><input type="checkbox" name="shotsOcr" ${r.screenshotsRequireOcr ? 'checked' : ''}><span>Только после автопоиска персональных данных</span></label>
        <p class="fld-h">Скриншот закрашивается на устройстве пользователя, сервер проверить закраску не может. Без автопоиска (старые телефоны, сбой распознавания) пользователь закрашивает всё сам — снимите вторую галочку, только если это допустимо.</p>
      </fieldset>
      <p class="form-err" role="alert" aria-live="assertive"></p>
      <div class="m-actions"><button type="submit" class="btn primary">Сохранить</button></div>
    </form></div>`);
}
async function saveSettings(form) {
  const g = form.global.value === '' ? null : Number(form.global.value);
  const d = Number(form.def.value);
  const err = form.querySelector('.form-err');
  if ((g !== null && !(g >= 0)) || !(d >= 0) || form.def.value === '') { err.textContent = 'Бюджеты — неотрицательные числа (общий можно оставить пустым).'; return; }
  err.textContent = '';
  const btn = form.querySelector('button[type="submit"]');
  btn.disabled = true;
  try {
    await put('/api/admin/settings', { globalMonthlyBudgetUsd: g, defaultUserBudgetUsd: d, screenshotsEnabled: form.shots.checked, screenshotsRequireOcr: form.shotsOcr.checked });
    toast('Настройки сохранены.', 'ok');
    Sound.play('accept');
  } catch (e) { err.textContent = e.message; Sound.play('error'); }
  finally { btn.disabled = false; }
}

// ── События ──────────────────────────────────────────────────────────────────
async function onClick(e) {
  const b = e.target.closest('[data-action]');
  if (!b) return;
  const a = b.dataset.action;
  if (a === 'back') {
    if (skillDirty) {
      const ok = await confirmDialog({ title: 'Несохранённые изменения', text: 'Изменения в скилле будут потеряны.', ok: 'Уйти', danger: true });
      if (!ok) return;
    }
    ctx.go('#studio');
  } else if (a === 'reload') loadTab();
  else if (a === 'save-user') saveUser(b.dataset.id);
  else if (a === 'copy-link') {
    const ok = await copyText(lastLink || '');
    toast(ok ? 'Ссылка скопирована.' : 'Скопируйте ссылку вручную.', ok ? 'ok' : 'warn');
  } else if (a === 'revoke') {
    const ok = await confirmDialog({ title: 'Отозвать приглашение?', text: 'Ссылка перестанет работать.', ok: 'Отозвать', danger: true });
    if (!ok) return;
    try { await del('/api/admin/invites/' + encodeURIComponent(b.dataset.id)); toast('Приглашение отозвано.', 'ok'); tabInvites(); }
    catch (err) { showError(err, 'Не удалось отозвать'); }
  } else if (a === 'audit-more') {
    b.disabled = true;
    try { await tabAudit(true); } catch (err) { showError(err); b.disabled = false; }
  } else if (a === 'skill') openSkill(b.dataset.agent);
}

function onSubmit(e) {
  const f = e.target;
  e.preventDefault();
  if (f.id === 'inv-form') createInvite(f);
  else if (f.id === 'sk-form') saveSkill(f);
  else if (f.id === 'set-form') saveSettings(f);
}

function onInput(e) {
  const t = e.target;
  const row = t.closest('tr[data-uid]');
  if (row) {
    const u = users.find((x) => x.id === row.dataset.uid);
    if (!u) return;
    const dirty = row.querySelector('[data-f="role"]').value !== u.role
      || row.querySelector('[data-f="status"]').value !== u.status
      || Number(row.querySelector('[data-f="monthlyBudgetUsd"]').value) !== Number(u.monthlyBudgetUsd);
    row.querySelector('[data-action="save-user"]').disabled = !dirty;
    row.classList.toggle('dirty', dirty);
    return;
  }
  if (t.name === 'content' && t.closest('#sk-form')) { skillDirty = true; t.closest('#sk-form').querySelector('.sk-state').textContent = 'Есть несохранённые изменения'; }
  if (t.id === 'usage-month' && /^\d{4}-\d{2}$/.test(t.value)) { usageMonth = t.value; tabUsage().catch(failed); }
}
