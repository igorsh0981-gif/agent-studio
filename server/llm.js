'use strict';
const config = require('./config');

// Модуль маскирования обязателен: без него сервер не запускается (fail-closed).
const maskLib = require('../shared/mask.js');
const { SERVER_IMAGE } = require('./images');
if (!maskLib || typeof maskLib.mask !== 'function' || !maskLib.PROTECT_SOURCE) {
  throw new Error('shared/mask.js не загружен — отправка данных в Anthropic запрещена');
}

// Защищаем только настоящие токены: [ТИП-N], [ТИП-SN] (до 9 цифр), [CVV], «[секрет скрыт]».
// Конструкция вида [КАРТА-8600123456789012] токеном не считается и маскируется заново.
const TOKEN_RE = new RegExp(maskLib.PROTECT_SOURCE.replace(/\|\\u0000.*$/, ''), 'g');

/**
 * Второй слой маскирования на сервере: всё, что клиент мог пропустить.
 * Существующие токены клиента защищаем, новые помечаем префиксом S, чтобы номера не пересеклись.
 * Один state на весь запрос: одно значение → один токен во всех частях запроса.
 */
const S_TOKEN_RE = /\[([A-ZА-ЯЁ]+)-S(\d{1,9})\]/g;

function createServerMasker() {
  const state = maskLib.newState();
  let count = 0;
  /** Учесть уже выданные серверные номера [ТИП-SN], чтобы новые не совпали с ними. */
  function reserve(text) {
    if (typeof text !== 'string') return;
    for (const m of text.matchAll(S_TOKEN_RE)) {
      const n = Number(m[2]);
      if (!(state.counters[m[1]] >= n)) state.counters[m[1]] = n;
    }
  }
  function maskText(text) {
    if (typeof text !== 'string' || !text) return text;
    const saved = [];
    const shielded = text.replace(TOKEN_RE, (m) => { saved.push(m); return `\u0000${saved.length - 1}\u0000`; });
    const r = maskLib.mask(shielded, state);
    if (!r.found || !r.found.length) return text;
    count += r.found.length;
    const renamed = r.text.replace(/\[([A-ZА-ЯЁ]+)-(\d+)\]/g, '[$1-S$2]');
    return renamed.replace(/\u0000(\d+)\u0000/g, (_, i) => saved[Number(i)]);
  }
  return { maskText, reserve, get count() { return count; } };
}

/** @param {string} text @param {string[]} [context] тексты прогона, чьи серверные токены нельзя переиспользовать */
function serverMask(text, context = []) {
  const m = createServerMasker();
  for (const c of context) m.reserve(c);
  m.reserve(text);
  const out = m.maskText(text);
  return { text: out, count: m.count };
}

function maskBlocks(content, masker) {
  if (typeof content === 'string') return masker.maskText(content);
  if (Array.isArray(content)) {
    return content.map((b) => {
      if (b && b.type === 'text') return { ...b, text: masker.maskText(b.text) };
      // Изображения уходят только те, что сервер сам собрал из закрашенных скриншотов прогона;
      // любой другой нетекстовый блок — отказ (замаскировать его содержимое нечем).
      if (b && b.type === 'image' && b[SERVER_IMAGE] === true) return b;
      throw new Error(`Блок «${b && b.type}» нельзя отправить: маскирование поддерживает только текст и скриншоты прогона`);
    });
  }
  return content;
}

/** Маскирует system и messages одним state: сначала system (детерминированно для кэша промпта), затем сообщения. */
function blockTexts(content) {
  if (typeof content === 'string') return [content];
  if (Array.isArray(content)) return content.filter((b) => b && b.type === 'text').map((b) => b.text);
  return [];
}

function maskRequest(system, messages) {
  const masker = createServerMasker();
  for (const t of blockTexts(system)) masker.reserve(t);
  for (const msg of messages) for (const t of blockTexts(msg.content)) masker.reserve(t);
  const sys = maskBlocks(system, masker);
  const msgs = messages.map((msg) => ({ ...msg, content: maskBlocks(msg.content, masker) }));
  return { system: sys, messages: msgs, count: masker.count };
}

function maskMessages(messages) {
  const r = maskRequest(undefined, messages);
  return { messages: r.messages, count: r.count };
}

/** Самопроверка при старте: если маскирование не работает, сервер не поднимается. */
function selfTest() {
  const probe = 'Карта 8600 1234 5678 9012, тел +998 90 123 45 67, ПИНФЛ 31234567890123, паспорт AA1234567, [КАРТА-8600123456789012]';
  const out = serverMask(probe).text;
  for (const raw of ['8600 1234 5678 9012', '90 123 45 67', '31234567890123', 'AA1234567', '8600123456789012']) {
    if (out.includes(raw)) throw new Error(`Самопроверка маскирования не пройдена: «${raw}» не замаскирован`);
  }
  return true;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function errorType(body) {
  try { const j = JSON.parse(body); return (j && j.error && j.error.type) || 'unknown'; } catch { return 'unknown'; }
}
/** Текст ошибки Anthropic для журнала: путь к полю и причина, без содержимого запроса. */
function errorMessage(body) {
  try { const j = JSON.parse(body); return String((j && j.error && j.error.message) || '').replace(/\s+/g, ' ').slice(0, 400); } catch { return ''; }
}
/** Понятный текст ошибки Anthropic API: что случилось и кто это исправляет. */
function apiErrorText(status, body) {
  if (status === 401) return 'Anthropic API не принял ключ (401): ANTHROPIC_API_KEY на сервере недействителен или отозван. Администратору нужно выпустить новый ключ в Claude Console и заменить переменную в Railway.';
  if (status === 403) return 'Ключу Anthropic API не хватает прав (403): проверьте рабочее пространство и права ключа в Claude Console.';
  if (status === 400 && /credit balance/i.test(body)) return 'На счёте Anthropic API закончились средства: пополните баланс в Claude Console (Plans & Billing).';
  if (status === 400) return 'Anthropic API отклонил запрос (слишком длинный контекст или неверные параметры)';
  if (status === 404) return 'Anthropic API не нашёл модель (404): проверьте названия моделей в настройках сервера.';
  if (status === 413) return 'Запрос к Anthropic API слишком большой (413): уменьшите задачу или число скриншотов.';
  return `Anthropic API вернул ошибку ${status}`;
}

/**
 * Проверка ключа при запуске: GET /v1/models. В журнал — только итог (код и тип ошибки), не ключ.
 * Запуск не останавливает: студия работает, но администратор видит причину в журнале.
 */
async function checkKey(log) {
  if (!config.anthropic.apiKey || /127\.0\.0\.1|localhost/.test(config.anthropic.baseUrl)) return null;
  try {
    const res = await fetch(`${config.anthropic.baseUrl}/v1/models?limit=1`, {
      headers: { 'x-api-key': config.anthropic.apiKey, 'anthropic-version': config.anthropic.version },
      signal: AbortSignal.timeout(15_000),
    });
    const t = await res.text().catch(() => '');
    if (res.ok) { log.info('anthropic key check: ok'); return { ok: true, status: res.status }; }
    const type = errorType(t);
    log.error({ status: res.status, type }, `anthropic key check: rejected ${res.status} ${type}`);
    return { ok: false, status: res.status, type };
  } catch (e) {
    log.warn({ err: e.message }, 'anthropic key check: no connection');
    return { ok: false, status: 0, type: 'network' };
  }
}
/** Ошибка с текстом, который можно показать пользователю */
function userError(message, extra = {}) { return Object.assign(new Error(message), { expose: true }, extra); }

/**
 * Потоковый вызов Messages API.
 * @returns {Promise<{text, toolInput, usage, stopReason, maskedCount}>}
 */
async function call({ model, system, messages, maxTokens = 4000, tools, toolChoice, onDelta, signal, log }) {
  if (!config.anthropic.apiKey && !/127\.0\.0\.1|localhost/.test(config.anthropic.baseUrl)) {
    throw userError('На сервере не задан ANTHROPIC_API_KEY');
  }
  const masked = maskRequest(system, messages);
  const body = { model, max_tokens: maxTokens, system: masked.system, messages: masked.messages, stream: true };
  if (tools) body.tools = tools;
  if (toolChoice) body.tool_choice = toolChoice;

  let attempt = 0;
  for (;;) {
    attempt++;
    const timeout = AbortSignal.timeout(10 * 60_000);
    const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res;
    try {
      res = await fetch(`${config.anthropic.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': config.anthropic.apiKey || 'test',
          'anthropic-version': config.anthropic.version,
        },
        body: JSON.stringify(body),
        signal: sig,
      });
    } catch (e) {
      if (signal && signal.aborted) throw e;
      if (attempt < 4) { await sleep(2000 * 2 ** (attempt - 1)); continue; }
      throw userError('Нет связи с Anthropic API');
    }
    if (res.status === 429 || res.status === 529 || res.status >= 500) {
      const ra = Number(res.headers.get('retry-after'));
      await res.text().catch(() => {});
      if (attempt < 4) { await sleep(ra > 0 ? Math.min(ra, 60) * 1000 : 2000 * 2 ** (attempt - 1)); continue; }
      throw userError(`Anthropic API перегружен (HTTP ${res.status})`);
    }
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      const type = errorType(t);
      log && log.error({ status: res.status, type, body: t.slice(0, 500) }, `anthropic error ${res.status} ${type}: ${errorMessage(t)}`);
      // подробности ответа API — только в журнал сервера; пользователю — что случилось и кто это чинит
      throw userError(apiErrorText(res.status, t));
    }
    const result = await readStream(res, onDelta);
    result.maskedCount = masked.count;
    return result;
  }
}

async function readStream(res, onDelta) {
  const decoder = new TextDecoder();
  let buf = '';
  let text = '';
  let toolJson = '';
  let inTool = false;
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  let stopReason = null;
  try {
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const dataLine = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
      if (!dataLine) continue;
      let ev;
      try { ev = JSON.parse(dataLine); } catch { continue; }
      switch (ev.type) {
        case 'message_start':
          Object.assign(usage, pickUsage(ev.message && ev.message.usage));
          break;
        case 'content_block_start':
          inTool = ev.content_block && ev.content_block.type === 'tool_use';
          break;
        case 'content_block_delta':
          if (ev.delta.type === 'text_delta') { text += ev.delta.text; if (onDelta) onDelta(ev.delta.text); }
          else if (ev.delta.type === 'input_json_delta') toolJson += ev.delta.partial_json;
          break;
        case 'content_block_stop':
          inTool = false;
          break;
        case 'message_delta':
          if (ev.delta && ev.delta.stop_reason) stopReason = ev.delta.stop_reason;
          if (ev.usage) Object.assign(usage, pickUsage(ev.usage, true));
          break;
        case 'error':
          throw userError('Anthropic API прервал ответ (перегрузка или внутренняя ошибка) — повторите шаг');
        default:
          break;
      }
    }
  }
  } catch (e) {
    // Токены уже потрачены: возвращаем частичный расход, чтобы учесть его в бюджете.
    // Если итоговый счётчик не пришёл, оцениваем вывод по длине текста (≈2,5 символа на токен).
    const est = Math.ceil((text.length + toolJson.length) / 2.5);
    e.partialUsage = { ...usage, output_tokens: Math.max(usage.output_tokens || 0, est) };
    throw e;
  }
  void inTool;
  let toolInput = null;
  if (toolJson) { try { toolInput = JSON.parse(toolJson); } catch { toolInput = null; } }
  return { text, toolInput, usage, stopReason };
}

function pickUsage(u, onlyOutput = false) {
  if (!u) return {};
  const r = {};
  for (const k of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
    if (typeof u[k] === 'number' && (!onlyOutput || k === 'output_tokens' || u[k] > 0)) r[k] = u[k];
  }
  return r;
}

module.exports = { call, checkKey, apiErrorText, errorMessage, serverMask, maskMessages, maskRequest, selfTest };
