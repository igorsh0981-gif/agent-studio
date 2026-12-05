// Обёртка над window.Mask (shared/mask.js, UMD): маскирование до отправки, хранение state, снятие масок при показе.
import { store } from './state.js';

const KEY = (id) => 'mask:' + id;
const PENDING = 'mask:pending';
const cache = new Map();

export function maskAvailable() {
  const M = window.Mask;
  return !!(M && typeof M.mask === 'function' && typeof M.newState === 'function');
}

/** Маскирует текст. Без shared/mask.js отправка запрещена (возвращает null).
 *  → { text, state, found: [{type(подпись), code, token, value}], summary } */
export function maskText(text, state) {
  if (!maskAvailable()) return null;
  const M = window.Mask;
  const st = state || M.newState();
  const r = M.mask(String(text ?? ''), st);
  const stOut = r.state || st;
  const found = normalizeFound(r.found, stOut);
  let summary = '';
  try { summary = typeof M.summarize === 'function' ? M.summarize(r.found) : ''; } catch { summary = ''; }
  if (!summary && found.length) summary = `Замаскировано значений: ${found.length}`;
  return { text: r.text, state: stOut, found, summary };
}

/** found из mask.js: [{type, token, label}]; исходное значение — в state.map[token] (только локально). */
export function normalizeFound(found, state) {
  if (!Array.isArray(found)) return [];
  const map = (state && state.map) || {};
  return found.map((f) => {
    if (typeof f !== 'object' || !f) return { type: '', code: '', value: String(f), token: '' };
    const token = f.token || '';
    const has = token && Object.prototype.hasOwnProperty.call(map, token);
    return {
      type: f.label || f.type || '',
      code: f.type || '',
      token,
      value: has ? map[token] : (f.value ?? '••• (не сохраняется)'),
    };
  });
}

export function summarize(found) {
  const n = (found || []).length;
  return n ? `Замаскировано значений: ${n}` : '';
}

let tokRe = null;
/** RegExp токенов маскирования по справочнику Mask.TYPES (например, [КАРТА-1], [CVV]). */
export function tokenRegex() {
  if (tokRe) return tokRe;
  const M = window.Mask;
  const types = M && M.TYPES ? Object.keys(M.TYPES) : ['КАРТА', 'ТЕЛЕФОН', 'ПИНФЛ', 'ПАСПОРТ', 'СЧЁТ', 'EMAIL', 'СЕКРЕТ', 'CVV'];
  const alt = types.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  tokRe = new RegExp('\\[(?:' + alt + ')(?:-\\d{1,5})?\\]', 'g');
  return tokRe;
}

function serialize(state) {
  const M = window.Mask;
  if (M && typeof M.serializeState === 'function') return M.serializeState(state);
  return JSON.stringify(state, (k, v) => (v instanceof Map ? { __map: Array.from(v.entries()) } : v));
}
function deserialize(s) {
  const M = window.Mask;
  if (M && typeof M.deserializeState === 'function') return M.deserializeState(s);
  return JSON.parse(s, (k, v) => (v && typeof v === 'object' && Array.isArray(v.__map) ? new Map(v.__map) : v));
}

export function savePending(state) {
  try { localStorage.setItem(PENDING, serialize(state)); } catch { /* */ }
}
export function commitPending(runId, state) {
  try {
    localStorage.setItem(KEY(runId), serialize(state));
    localStorage.removeItem(PENDING);
  } catch { /* */ }
  cache.set(runId, state);
}
export function saveState(runId, state) {
  try { localStorage.setItem(KEY(runId), serialize(state)); } catch { /* */ }
  cache.set(runId, state);
}
export function loadState(runId) {
  if (!runId) return null;
  if (cache.has(runId)) return cache.get(runId);
  let st = null;
  try {
    const s = localStorage.getItem(KEY(runId));
    if (s) st = deserialize(s);
  } catch { st = null; }
  cache.set(runId, st);
  return st;
}
export function hasState(runId) { return !!loadState(runId); }
export function dropState(runId) {
  try { localStorage.removeItem(KEY(runId)); } catch { /* */ }
  cache.delete(runId);
}

/** Снять маски для показа/скачивания (если для прогона есть state и не включён режим «Показать замаскированное»). */
export function unmask(text, runId, { force = false } = {}) {
  const t = String(text ?? '');
  if (!t) return t;
  if (store.showMasked && !force) return t;
  const st = loadState(runId);
  const M = window.Mask;
  if (!st || !M || typeof M.unmask !== 'function') return t;
  try { return M.unmask(t, st); } catch { return t; }
}
