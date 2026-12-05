// Просмотр артефактов, скачивание одного файла и «Пакет» (/bundle → .md и .zip). Всё показываемое и скачиваемое — через unmask.
import { html, setHtml, fmt, highlightTokens, downloadBlob, safeFileName, KIND_EXT, KIND_MIME, fmtDate, fmtUsd, copyText } from '../util.js';
import { get } from '../api.js';
import { openModal, toast, showError } from '../ui.js';
import { unmask, hasState, tokenRegex } from '../masking.js';
import { store, setShowMasked, subscribe } from '../state.js';
import { agentInfo, runStatusLabel } from '../themes.js';
import { Sound } from '../sound.js';

const contentCache = new Map(); // artifactId → content

export async function fetchArtifact(id) {
  if (contentCache.has(id)) return contentCache.get(id);
  const r = await get(`/api/artifacts/${encodeURIComponent(id)}`);
  const a = r.artifact || r;
  contentCache.set(id, a);
  return a;
}

const KIND_LABEL = { md: 'Markdown', html: 'HTML-прототип', yaml: 'YAML', csv: 'CSV', txt: 'Текст' };

/** Тело артефакта для показа. → SafeHtml */
export function renderArtifactBody(a, runId) {
  if (a.kind === 'html') {
    return html`<div class="proto-wrap">
      <p class="fld-h">Прототип исполняется изолированно (sandbox, без доступа к студии); данные в нём показаны в замаскированном виде.</p>
      <div class="proto-frame"><iframe src="/proto/${encodeURIComponent(a.id)}?embed=1" sandbox="allow-scripts allow-forms" title="${a.name}" loading="lazy" referrerpolicy="no-referrer"></iframe></div></div>`;
  }
  const text = unmask(a.content || '', runId);
  if (a.kind === 'md') {
    const safe = fmt(text);
    return html`<div class="arch-art-text art-md">${store.showMasked ? highlightTokens(safe, tokenRegex()) : safe}</div>`;
  }
  return html`<pre class="art-pre">${text}</pre>`;
}

export function downloadArtifact(a, runId) {
  const ext = KIND_EXT[a.kind] || 'txt';
  const text = unmask(a.content || '', runId, { force: true });
  // имя файла — без снятия масок: персональные данные не попадают в историю загрузок
  downloadBlob(new Blob([text], { type: KIND_MIME[a.kind] || KIND_MIME.txt }), safeFileName(a.name, ext));
}

/** Модальное окно просмотра артефакта. */
export function openArtifactViewer(runId, meta) {
  let art = meta;
  const unsub = subscribe((w) => { if (w === 'masked') renderBody(); });
  const m = openModal({
    title: unmask(meta.name, runId),
    wide: true,
    cls: 'art-modal',
    onClose: () => unsub(),
    build(body) {
      const a = agentInfo(meta.agent || 'jarvis');
      setHtml(body, html`<div class="art-bar">
          <span class="art-kind">${KIND_LABEL[meta.kind] || meta.kind}${meta.version > 1 ? ` · версия ${meta.version}` : ''}</span>
          ${meta.agent ? html`<span class="art-by" style="color:${a.color}">${a.name}</span>` : ''}
          <span class="sp"></span>
          ${hasState(runId) && meta.kind !== 'html' ? html`<label class="tgl"><input type="checkbox" data-m="masked" ${store.showMasked ? 'checked' : ''}><span>Показать замаскированное</span></label>` : ''}
          ${meta.kind === 'html' ? html`<a class="art-dl-btn" href="/proto/${encodeURIComponent(meta.id)}/view" target="_blank" rel="noopener noreferrer">⛶ Открыть в новой вкладке</a>` : ''}
          <button type="button" class="art-dl-btn" data-m="dl">⬇ .${KIND_EXT[meta.kind] || 'txt'}</button>
        </div>
        <div class="art-view" aria-live="polite"><div class="arch-empty">Загрузка…</div></div>`);
      const cb = body.querySelector('[data-m="masked"]');
      cb && cb.addEventListener('change', () => setShowMasked(cb.checked));
      body.querySelector('[data-m="dl"]').addEventListener('click', async () => {
        try { art = await fetchArtifact(meta.id); downloadArtifact(art, runId); }
        catch (e) { showError(e, 'Не удалось скачать'); }
      });
    },
  });
  const view = m.body.querySelector('.art-view');
  function renderBody() {
    if (!art || art.content == null) return;
    setHtml(view, renderArtifactBody(art, runId));
    const cb = m.body.querySelector('[data-m="masked"]');
    if (cb) cb.checked = store.showMasked;
  }
  (async () => {
    try {
      if (meta.kind === 'html') { setHtml(view, renderArtifactBody(meta, runId)); return; }
      art = await fetchArtifact(meta.id);
      renderBody();
    } catch (e) {
      setHtml(view, html`<div class="arch-empty err">Не удалось загрузить артефакт: ${e.message}</div>`);
    }
  })();
  return m;
}

// ── Пакет ────────────────────────────────────────────────────────────────────
async function bundle(runId) {
  return get(`/api/runs/${encodeURIComponent(runId)}/bundle`);
}

function bundleMarkdown(b, runId) {
  const u = (t) => unmask(t || '', runId, { force: true });
  const r = b.run || {};
  const lines = [
    `# ${u(r.title) || 'Прогон'}`,
    '',
    `> Agent Studio v5 · прогон ${r.id || runId} · ${fmtDate(r.createdAt)} · ${runStatusLabel(r.status)} · ${fmtUsd(r.costUsd)}`,
    '',
    '## Задача',
    '',
    u(r.task),
    '',
  ];
  (b.artifacts || []).forEach((a) => {
    lines.push('---', '', `## ${u(a.name)}`, '');
    if (a.kind === 'md') lines.push(u(a.content));
    else lines.push('```' + (a.kind === 'txt' ? '' : a.kind), u(a.content), '```');
    lines.push('');
  });
  return lines.join('\n');
}

/** Имя пакета без персональных данных: AgentStudio_<дата>_<id>. */
function bundleName(b, runId, ext) {
  const d = (b.run?.createdAt || new Date().toISOString()).slice(0, 10);
  return safeFileName(`AgentStudio_${d}_${String(runId).slice(0, 8)}_пакет`, ext);
}

export async function downloadBundleMd(runId) {
  try {
    const b = await bundle(runId);
    if (!(b.artifacts || []).length) { toast('В прогоне пока нет артефактов.', 'warn'); return; }
    const name = bundleName(b, runId, 'md');
    downloadBlob(new Blob([bundleMarkdown(b, runId)], { type: KIND_MIME.md }), name);
    Sound.play('done');
  } catch (e) { showError(e, 'Не удалось собрать пакет'); }
}

export async function downloadBundleZip(runId) {
  try {
    const b = await bundle(runId);
    const arts = b.artifacts || [];
    if (!arts.length) { toast('В прогоне пока нет артефактов.', 'warn'); return; }
    const { makeZip } = await import('../zip.js');
    const files = [{ name: '00_Пакет.md', text: bundleMarkdown(b, runId) }];
    arts.forEach((a, i) => {
      files.push({
        name: safeFileName(String(i + 1).padStart(2, '0') + '_' + a.name, KIND_EXT[a.kind] || 'txt'),
        text: unmask(a.content || '', runId, { force: true }),
      });
    });
    const name = bundleName(b, runId, 'zip');
    downloadBlob(makeZip(files), name);
    Sound.play('done');
  } catch (e) { showError(e, 'Не удалось собрать архив'); }
}

export async function copyBundle(runId) {
  try {
    const b = await bundle(runId);
    const ok = await copyText(bundleMarkdown(b, runId));
    toast(ok ? 'Пакет скопирован в буфер обмена.' : 'Не удалось скопировать — используйте скачивание.', ok ? 'ok' : 'warn');
  } catch (e) { showError(e, 'Не удалось скопировать'); }
}
