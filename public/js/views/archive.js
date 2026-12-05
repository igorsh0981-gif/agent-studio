// Архив прогонов (оверлей в стиле v4): мои / команда / все (админ), поиск, просмотр артефактов, открытие, удаление.
import { html, setHtml, fmtDate, fmtUsd, debounce } from '../util.js';
import { get, del } from '../api.js';
import { store, isAdmin } from '../state.js';
import { unmask, dropState } from '../masking.js';
import { runStatusLabel, agentInfo } from '../themes.js';
import { confirmDialog, toast, showError } from '../ui.js';
import { fetchArtifact, renderArtifactBody, downloadArtifact, downloadBundleMd, downloadBundleZip } from './artifacts.js';
import { Sound } from '../sound.js';

let openState = null;

/** Закрыть архив, если он открыт (выход, истечение сессии). */
export function closeArchive() {
  if (openState && openState.close) openState.close();
}

export function openArchive({ go }) {
  if (openState) return;
  const prevFocus = document.activeElement;
  const ov = document.createElement('div');
  ov.className = 'arch-overlay open';
  const scopes = [['mine', 'Мои'], ['team', 'Команда']];
  if (isAdmin()) scopes.push(['all', 'Все']);
  setHtml(ov, html`<div class="arch-modal" role="dialog" aria-modal="true" aria-labelledby="arch-t">
    <div class="arch-modal-header">
      <h2 class="arch-modal-title" id="arch-t">Архив прогонов</h2>
      <div class="seg arch-scope" role="tablist" aria-label="Какие прогоны показать">${scopes.map(([k, l], i) => html`<button type="button" role="tab" class="seg-btn ${i === 0 ? 'on' : ''}" aria-selected="${i === 0 ? 'true' : 'false'}" data-scope="${k}">${l}</button>`)}</div>
      <label class="sr-only" for="arch-search">Поиск по архиву</label>
      <input class="arch-search" id="arch-search" type="search" placeholder="Поиск…" autocomplete="off">
      <button type="button" class="arch-close" data-a="close">✕ Закрыть</button>
    </div>
    <div class="arch-body">
      <div class="arch-list" id="arch-list" role="listbox" aria-label="Прогоны"><div class="arch-empty">Загрузка…</div></div>
      <div class="arch-detail" id="arch-detail"><div class="arch-empty">← Выберите прогон</div></div>
    </div></div>`);
  document.getElementById('overlays').appendChild(ov);
  const st = { scope: 'mine', runs: [], q: '', selected: null, detail: null, tab: null, ov, go, close };
  openState = st;
  const list = ov.querySelector('#arch-list');
  const detail = ov.querySelector('#arch-detail');
  const search = ov.querySelector('#arch-search');
  search.focus();

  function close() {
    if (!openState) return;
    openState = null;
    document.removeEventListener('keydown', onKey, true);
    ov.remove();
    prevFocus && prevFocus.focus && prevFocus.focus();
  }
  function onKey(e) { if (e.key === 'Escape') { e.stopPropagation(); close(); } }
  document.addEventListener('keydown', onKey, true);
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });

  async function load() {
    setHtml(list, html`<div class="arch-empty">Загрузка…</div>`);
    try {
      const r = await get('/api/runs?scope=' + st.scope);
      st.runs = r.runs || [];
      renderList();
    } catch (e) {
      setHtml(list, html`<div class="arch-empty err">${e.message}<button type="button" class="arch-load-btn" data-a="reload">Повторить</button></div>`);
    }
  }

  function filtered() {
    const q = st.q.trim().toLowerCase();
    if (!q) return st.runs;
    return st.runs.filter((r) => (unmask(r.title, r.id) + ' ' + unmask(r.task, r.id) + ' ' + (r.owner?.name || '')).toLowerCase().includes(q));
  }

  function canDelete(r) {
    return store.user && (r.owner?.id === store.user.id || isAdmin());
  }

  function renderList() {
    const runs = filtered();
    if (!runs.length) {
      setHtml(list, html`<div class="arch-empty">${st.runs.length ? 'Ничего не найдено' : st.scope === 'mine' ? 'У вас пока нет прогонов' : 'Прогонов пока нет'}</div>`);
      return;
    }
    setHtml(list, html`${runs.map((r) => html`<div class="arch-item ${r.id === st.selected ? 'selected' : ''}" role="option" tabindex="0" aria-selected="${r.id === st.selected ? 'true' : 'false'}" data-id="${r.id}">
      <div class="arch-item-query">${unmask(r.title || r.task, r.id)}</div>
      <div class="arch-item-meta"><span>${fmtDate(r.createdAt)}</span><span class="rs rs-${r.status}">${runStatusLabel(r.status)}</span><span>${fmtUsd(r.costUsd)}</span>
        ${canDelete(r) ? html`<button type="button" class="arch-item-del" data-a="del" data-id="${r.id}" aria-label="Удалить прогон">🗑</button>` : ''}</div>
      ${st.scope !== 'mine' && r.owner ? html`<div class="arch-item-own">${r.owner.name}${r.visibility === 'team' ? ' · команда' : ''}</div>` : ''}
    </div>`)}`);
  }

  async function select(id) {
    st.selected = id;
    renderList();
    setHtml(detail, html`<div class="arch-empty">⏳ Загрузка…</div>`);
    try {
      const r = await get('/api/runs/' + encodeURIComponent(id));
      if (st.selected !== id) return;
      st.detail = r;
      st.tab = (r.artifacts || [])[0]?.id || null;
      renderDetail();
    } catch (e) {
      setHtml(detail, html`<div class="arch-empty err">Ошибка загрузки: ${e.message}</div>`);
    }
  }

  function renderDetail() {
    const d = st.detail;
    if (!d) return;
    const run = d.run;
    const arts = d.artifacts || [];
    const steps = d.steps || [];
    const agents = Array.from(new Set(steps.map((s) => s.agent)));
    setHtml(detail, html`<div class="arch-detail-header">
        <div class="arch-detail-query">${unmask(run.title || run.task, run.id)}</div>
        <div class="arch-detail-meta">${fmtDate(run.createdAt)} · ${runStatusLabel(run.status)} · ${arts.length} арт. · ${fmtUsd(run.costUsd)}${run.owner ? ` · ${run.owner.name}` : ''}${run.legacy ? ' · импорт v4' : ''}</div>
        ${agents.length ? html`<div class="arch-agents">${agents.map((a) => html`<span class="arch-ag" style="--c:${agentInfo(a).color}">${agentInfo(a).name}</span>`)}</div>` : ''}
      </div>
      ${arts.length ? html`<div class="arch-art-tabs" role="tablist">${arts.map((a) => html`<button type="button" role="tab" class="arch-art-tab ${a.id === st.tab ? 'active' : ''}" aria-selected="${a.id === st.tab ? 'true' : 'false'}" data-a="tab" data-id="${a.id}">${unmask(a.name, run.id)}</button>`)}</div>
        <div class="arch-art-content" id="arch-art-view"><div class="arch-empty">Загрузка…</div></div>`
        : html`<div class="arch-art-content"><div class="arch-empty">Нет артефактов</div></div>`}
      <div class="arch-art-actions">
        <button type="button" class="arch-load-btn" data-a="open">↩ Открыть в студии</button>
        ${arts.length ? html`<button type="button" class="art-dl-btn" data-a="dl">⬇ Артефакт</button>
          <button type="button" class="art-dl-btn" data-a="md">📦 Пакет .md</button>
          <button type="button" class="art-dl-btn" data-a="zip">🗜 Файлы .zip</button>` : ''}
      </div>`);
    if (st.tab) showTab(st.tab);
  }

  async function showTab(id) {
    st.tab = id;
    detail.querySelectorAll('.arch-art-tab').forEach((t) => {
      const on = t.dataset.id === id;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    const view = detail.querySelector('#arch-art-view');
    if (!view) return;
    const meta = (st.detail.artifacts || []).find((a) => a.id === id);
    if (!meta) return;
    try {
      const a = meta.kind === 'html' ? meta : await fetchArtifact(id);
      if (st.tab !== id) return;
      setHtml(view, renderArtifactBody(a, st.detail.run.id));
    } catch (e) {
      setHtml(view, html`<div class="arch-empty err">${e.message}</div>`);
    }
  }

  async function remove(id) {
    const r = st.runs.find((x) => x.id === id);
    const ok = await confirmDialog({ title: 'Удалить прогон?', text: `«${unmask(r?.title || '', id)}» и все его артефакты будут удалены без возможности восстановления.`, ok: 'Удалить', danger: true });
    if (!ok) return;
    try {
      await del('/api/runs/' + encodeURIComponent(id));
      dropState(id);
      st.runs = st.runs.filter((x) => x.id !== id);
      if (st.selected === id) { st.selected = null; st.detail = null; setHtml(detail, html`<div class="arch-empty">← Выберите прогон</div>`); }
      renderList();
      toast('Прогон удалён.', 'ok');
      Sound.play('switch');
    } catch (e) { showError(e, 'Не удалось удалить'); }
  }

  ov.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-a],[data-scope],.arch-item');
    if (!b) return;
    if (b.dataset.scope) {
      st.scope = b.dataset.scope;
      ov.querySelectorAll('[data-scope]').forEach((x) => { const on = x === b; x.classList.toggle('on', on); x.setAttribute('aria-selected', on ? 'true' : 'false'); });
      st.selected = null;
      setHtml(detail, html`<div class="arch-empty">← Выберите прогон</div>`);
      load();
      return;
    }
    const a = b.dataset.a;
    if (a === 'close') return close();
    if (a === 'reload') return load();
    if (a === 'del') { e.stopPropagation(); return remove(b.dataset.id); }
    if (a === 'tab') return showTab(b.dataset.id);
    if (a === 'open') { const id = st.detail?.run?.id; close(); go('#run=' + id); return; }
    if (a === 'dl') {
      try { const art = await fetchArtifact(st.tab); downloadArtifact(art, st.detail.run.id); } catch (err) { showError(err); }
      return;
    }
    if (a === 'md') return downloadBundleMd(st.detail.run.id);
    if (a === 'zip') return downloadBundleZip(st.detail.run.id);
    if (b.classList.contains('arch-item')) select(b.dataset.id);
  });
  ov.addEventListener('keydown', (e) => {
    const it = e.target.closest('.arch-item');
    if (it && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); select(it.dataset.id); }
  });
  search.addEventListener('input', debounce(() => { st.q = search.value; renderList(); }, 150));
  load();
  return { close };
}
