// fetch-обёртка: same-origin cookie, X-CSRF-Token на не-GET, 401 → вход, stepup_required → passkey/пароль и повтор.
import { store } from './state.js';
import { passkeyStepUp } from './passkey.js';
import { promptPassword } from './ui.js';

let csrf = null;
let onUnauthorized = () => {};

export function setCsrf(v) { csrf = v || null; }
export function getCsrf() { return csrf; }
export function setUnauthorizedHandler(fn) { onUnauthorized = fn; }

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

const FALLBACK = {
  0: 'Нет связи с сервером. Проверьте подключение и повторите.',
  400: 'Проверьте введённые данные.',
  401: 'Войдите в студию.',
  402: 'Недостаточно бюджета для запуска.',
  403: 'Недостаточно прав для этого действия.',
  404: 'Не найдено.',
  409: 'Конфликт: данные уже изменились.',
  413: 'Слишком большой объём данных.',
  423: 'Вход временно заблокирован на 15 минут после серии неудачных попыток.',
  429: 'Слишком много запросов. Подождите немного и повторите.',
  500: 'Ошибка сервера. Повторите позже.',
};
const CODE_BY_STATUS = { 401: 'unauthorized', 402: 'budget_exceeded', 403: 'forbidden', 404: 'not_found', 409: 'conflict', 423: 'locked', 429: 'rate_limited' };

async function rawRequest(path, { method = 'GET', body, signal } = {}) {
  const headers = { Accept: 'application/json' };
  const opts = { method, credentials: 'same-origin', headers, signal, cache: 'no-store' };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  if (method !== 'GET' && method !== 'HEAD' && csrf) headers['X-CSRF-Token'] = csrf;
  let res;
  try {
    res = await fetch(path, opts);
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    throw new ApiError(0, 'network', FALLBACK[0]);
  }
  let data = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) data = await res.json().catch(() => null);
  if (res.ok) return data ?? {};
  const err = (data && data.error) || {};
  const code = err.code || CODE_BY_STATUS[res.status] || (res.status >= 500 ? 'internal' : 'error');
  const msg = err.message || FALLBACK[res.status] || (res.status >= 500 ? FALLBACK[500] : `Ошибка ${res.status}`);
  throw new ApiError(res.status, code, msg, { method: err.method, details: err.details });
}

/**
 * Запрос к API.
 * opts.auth=false — не переходить на экран входа при 401 (форма входа, проверки).
 * opts.stepup=false — не выполнять step-up автоматически.
 */
export async function api(path, opts = {}) {
  const { auth = true, stepup = true } = opts;
  let body = opts.body;
  let csrfRetried = false;
  let attempts = 0;
  let passwordMode = false;
  let lastPwError = '';
  for (;;) {
    try {
      return await rawRequest(path, { ...opts, body });
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      if (e.status === 401 && auth && !passwordMode) {
        onUnauthorized(e);
        throw e;
      }
      if (e.code === 'csrf' && !csrfRetried) {
        csrfRetried = true;
        await refreshCsrf();
        continue;
      }
      if (e.code === 'stepup_required' && stepup && attempts < 4) {
        attempts++;
        const method = e.method || (store.user?.hasPasskey ? 'passkey' : 'password');
        if (method === 'passkey' && !passwordMode) {
          await passkeyStepUp(); // бросает ApiError('stepup_cancelled') при отмене
          continue;
        }
        // Пароль: кладётся в тело исходного запроса
        if (passwordMode) lastPwError = e.message || 'Неверный пароль';
        passwordMode = true;
        const pw = await promptPassword({ error: lastPwError });
        if (!pw) throw new ApiError(403, 'stepup_cancelled', 'Действие отменено: подтверждение не получено.');
        body = { ...(opts.body || {}), password: pw };
        continue;
      }
      throw e;
    }
  }
}

export async function refreshCsrf() {
  try {
    const s = await rawRequest('/api/auth/state');
    if (s && s.csrf) setCsrf(s.csrf);
    return s;
  } catch { return null; }
}

export const get = (p, o) => api(p, { ...o, method: 'GET' });
export const post = (p, body = {}, o) => api(p, { ...o, method: 'POST', body });
export const patch = (p, body = {}, o) => api(p, { ...o, method: 'PATCH', body });
export const put = (p, body = {}, o) => api(p, { ...o, method: 'PUT', body });
export const del = (p, o) => api(p, { ...o, method: 'DELETE' });

/** Человеческое сообщение для ошибок входа. */
export function loginErrorText(e) {
  if (!(e instanceof ApiError)) return 'Не удалось выполнить вход.';
  if (e.code === 'locked' || e.status === 423) return e.message && e.message.length > 8 ? e.message : FALLBACK[423];
  if (e.code === 'rate_limited' || e.status === 429) return e.message || FALLBACK[429];
  if (e.status === 401) return 'Неверный email или пароль.';
  return e.message || 'Не удалось выполнить вход.';
}
