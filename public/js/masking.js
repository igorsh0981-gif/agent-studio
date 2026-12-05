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
  // -S1, -S2 … — токены второго слоя маскирования на сервере
  tokRe = new RegExp('\\[(?:' + alt + ')(?:-S?\\d{1,5})?\\]', 'g');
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

// Таблица масок содержит исходные персональные данные и принадлежит тому, кто её создал.
// На общем устройстве другой пользователь (например, открыв командный прогон) не должен видеть
// значения из чужой таблицы — поэтому таблица помечается id владельца и применяется только для него.
// Реальные значения не должны жить на устройстве бесконечно: таблица хранится не дольше 14 дней
// (ts — время создания), а при выходе и при истечении сессии (401) удаляются все таблицы mask:*.
const TTL_MS = 14 * 24 * 3600 * 1000;
const me = () => (store.user && store.user.id) || null;
function stamp(state) {
  if (state && typeof state === 'object') {
    if (!state.owner && me()) state.owner = me();
    if (!state.ts) state.ts = Date.now();
  }
  return state;
}
const expired = (st) => !!(st && st.ts && Date.now() - st.ts > TTL_MS);
// Таблица без владельца (записанная прежней версией) считается чужой и при старте удаляется
function mine(st) {
  return st && !expired(st) && st.owner && st.owner === me() ? st : null;
}
function readStored(runId) {
  try {
    const s = localStorage.getItem(KEY(runId));
    const st = s ? deserialize(s) : null;
    if (expired(st)) { localStorage.removeItem(KEY(runId)); return null; }
    return st;
  } catch { return null; }
}

/** Удалить таблицы масок: все (выход, 401) или только просроченные (старт приложения). */
export function purgeMaskTables({ all = false } = {}) {
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('mask:')) keys.push(k);
    }
    for (const k of keys) {
      if (all) { localStorage.removeItem(k); continue; }
      let st = null;
      try { st = deserialize(localStorage.getItem(k)); } catch { st = null; }
      if (!st || expired(st) || !st.ts || !st.owner) localStorage.removeItem(k);
    }
  } catch { /* хранилище недоступно */ }
  if (all) cache.clear();
  else for (const [id, st] of cache) if (expired(st)) cache.delete(id);
}

export function savePending(state) {
  stamp(state);
  try { localStorage.setItem(PENDING, serialize(state)); } catch { /* */ }
}
export function commitPending(runId, state) {
  stamp(state);
  try {
    localStorage.setItem(KEY(runId), serialize(state));
    localStorage.removeItem(PENDING);
  } catch { /* */ }
  cache.set(runId, state);
}
export function saveState(runId, state) {
  stamp(state);
  // Чужую таблицу на этом устройстве не перезаписываем — иначе её владелец потеряет исходные значения
  const stored = readStored(runId);
  if (!stored || mine(stored)) {
    try { localStorage.setItem(KEY(runId), serialize(state)); } catch { /* */ }
  }
  cache.set(runId, state);
}
export function loadState(runId) {
  if (!runId) return null;
  if (!cache.has(runId)) cache.set(runId, readStored(runId));
  return mine(cache.get(runId));
}

/**
 * Новая таблица для прогона, у которого на этом устройстве нет своей (админ меняет чужой план,
 * прогон открыт на другом устройстве): нумерация продолжается после токенов, уже стоящих в тексте
 * прогона, чтобы новое значение не получило, например, тот же [КАРТА-1], что и другая карта в задаче.
 */
export function seedState(...texts) {
  const M = window.Mask;
  if (!M || typeof M.newState !== 'function') return null;
  const st = M.newState();
  const re = /\[([A-Za-zА-ЯЁа-яё]+)-(\d{1,9})\]/g;
  for (const t of texts) {
    for (const m of String(t || '').matchAll(re)) {
      const n = Number(m[2]);
      if (!(st.counters[m[1]] >= n)) st.counters[m[1]] = n;
    }
  }
  return stamp(st);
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
