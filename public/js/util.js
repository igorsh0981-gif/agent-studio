// Общие помощники: безопасная сборка HTML, форматирование markdown (fmt из v4), даты, деньги, скачивание.

/** Экранирование для текста и атрибутов. */
export function escHtml(t) {
  return String(t ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Обёртка «уже безопасного» HTML. Всё остальное при интерполяции экранируется. */
export class SafeHtml {
  constructor(s) { this.s = s; }
  toString() { return this.s; }
}
export const raw = (s) => new SafeHtml(String(s));

function part(v) {
  if (v == null || v === false) return '';
  if (v instanceof SafeHtml) return v.s;
  if (Array.isArray(v)) return v.map(part).join('');
  return escHtml(v);
}

/** Тег шаблона: html`<b>${userText}</b>` — значения экранируются автоматически. */
export function html(strings, ...vals) {
  let out = strings[0];
  for (let i = 0; i < vals.length; i++) out += part(vals[i]) + strings[i + 1];
  return new SafeHtml(out);
}

/** Вставка только SafeHtml — защита от случайного innerHTML с сырыми данными. */
export function setHtml(el, safe) {
  if (!el) return;
  if (!(safe instanceof SafeHtml)) throw new Error('setHtml: ожидается SafeHtml');
  el.innerHTML = safe.s;
}

/** markdown → HTML (fmt из v4, с экранированием). Возвращает SafeHtml. */
export function fmt(t) {
  t = String(t ?? '');
  const blocks = [];
  t = t.replace(/\x00/g, '');
  t = t.replace(/```(\w*)\n?([\s\S]*?)```/g, (_, l, c) => {
    const i = blocks.length;
    blocks.push(`<pre><code>${escHtml(c.trim())}</code></pre>`);
    return `\x00CODE${i}\x00`;
  });
  t = escHtml(t);
  t = t.replace(/\x00CODE(\d+)\x00/g, (_, i) => blocks[+i] ?? '');
  t = t.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  t = t.replace(/^#{1,4} (.+)$/gm, '<h4>$1</h4>');
  t = t.replace(/^---$/gm, '<hr>');
  t = t.replace(/^\|(.+)\|\n\|[-| :]+\|\n((?:\|.+\|\n?)+)/gm, (_, hdr, rows) => {
    const ths = hdr.split('|').filter((c) => c.trim()).map((c) => `<th>${c.trim()}</th>`).join('');
    const trs = rows.trim().split('\n').map((r) => {
      const tds = r.split('|').filter((c) => c.trim()).map((c) => `<td>${c.trim()}</td>`).join('');
      return `<tr>${tds}</tr>`;
    }).join('');
    return `<div class="tbl"><table><tr>${ths}</tr>${trs}</table></div>`;
  });
  t = t.replace(/^[-*] (.+)$/gm, '<li>$1</li>').replace(/(<li>[\s\S]+?<\/li>)/g, '<ul>$1</ul>').replace(/<\/ul>\s*<ul>/g, '');
  t = t.replace(/\n{2,}/g, '</p><p>');
  if (!t.startsWith('<')) t = '<p>' + t + '</p>';
  return new SafeHtml(t);
}

/** Подсветка токенов маскирования вида [КАРТА-1] в уже экранированном HTML. */
export function highlightTokens(safe, re) {
  const rx = re || /\[[A-ZА-ЯЁ_]{2,24}(?:-\d{1,5})?\]/g;
  return new SafeHtml(safe.s.replace(rx, (m) => `<span class="mask-tok">${m}</span>`));
}

/** Цвет из API — только безопасные значения для style. */
export function safeColor(c, fallback = 'var(--accent)') {
  const s = String(c ?? '').trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(s)) return s;
  if (/^(rgb|rgba|hsl|hsla)\([\d\s.,%/]+\)$/.test(s)) return s;
  return fallback;
}

export function fmtUsd(v, digits) {
  const n = Number(v) || 0;
  const d = digits ?? (n !== 0 && Math.abs(n) < 1 ? 3 : 2);
  return '$' + n.toFixed(d);
}

export function fmtTime(d) {
  const x = d ? new Date(d) : new Date();
  if (isNaN(x)) return '';
  return x.toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' });
}

export function fmtDate(d, withTime = true) {
  if (!d) return '—';
  const x = new Date(d);
  if (isNaN(x)) return '—';
  const o = { day: '2-digit', month: '2-digit', year: '2-digit' };
  if (withTime) Object.assign(o, { hour: '2-digit', minute: '2-digit' });
  return x.toLocaleString('ru', o);
}

export function plural(n, one, few, many) {
  const a = Math.abs(n) % 100, b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

export function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

export function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function safeFileName(name, ext) {
  const base = String(name || 'artifact').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').replace(/\s+/g, '_').slice(0, 90) || 'artifact';
  return ext ? `${base}.${ext}` : base;
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}

export function initials(name) {
  const s = String(name || '').trim();
  if (!s) return '?';
  const parts = s.split(/\s+/);
  return (parts[0][0] + (parts[1] ? parts[1][0] : '')).toUpperCase();
}

export const KIND_EXT = { md: 'md', html: 'html', yaml: 'yaml', csv: 'csv', txt: 'txt' };
export const KIND_MIME = {
  md: 'text/markdown;charset=utf-8',
  html: 'text/html;charset=utf-8',
  yaml: 'application/yaml;charset=utf-8',
  csv: 'text/csv;charset=utf-8',
  txt: 'text/plain;charset=utf-8',
};
