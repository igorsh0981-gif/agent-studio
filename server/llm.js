'use strict';
const config = require('./config');

let maskLib = null;
function getMask() {
  if (maskLib) return maskLib;
  try { maskLib = require('../shared/mask.js'); } catch { maskLib = { mask: (t) => ({ text: t, found: [] }), newState: () => ({}) }; }
  return maskLib;
}

const TOKEN_RE = /\[[A-ZА-ЯЁ]+(?:-[A-ZА-ЯЁ]?\d+)?\]/g;

// Второй слой маскирования на сервере: всё, что клиент мог пропустить.
// Существующие токены клиента защищаем, новые помечаем префиксом S, чтобы номера не пересеклись.
function serverMask(text) {
  if (typeof text !== 'string' || !text) return { text, count: 0 };
  const saved = [];
  const shielded = text.replace(TOKEN_RE, (m) => { saved.push(m); return `\u0000${saved.length - 1}\u0000`; });
  const m = getMask();
  const r = m.mask(shielded, m.newState());
  if (!r.found || !r.found.length) return { text, count: 0 };
  const renamed = r.text.replace(/\[([A-ZА-ЯЁ]+)-(\d+)\]/g, '[$1-S$2]');
  const restored = renamed.replace(/\u0000(\d+)\u0000/g, (_, i) => saved[Number(i)]);
  return { text: restored, count: r.found.length };
}

function maskMessages(messages) {
  let count = 0;
  const out = messages.map((msg) => {
    if (typeof msg.content === 'string') {
      const r = serverMask(msg.content); count += r.count;
      return { ...msg, content: r.text };
    }
    if (Array.isArray(msg.content)) {
      return {
        ...msg,
        content: msg.content.map((b) => {
          if (b.type === 'text') { const r = serverMask(b.text); count += r.count; return { ...b, text: r.text }; }
          return b;
        }),
      };
    }
    return msg;
  });
  return { messages: out, count };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Потоковый вызов Messages API.
 * @returns {Promise<{text, toolInput, usage, stopReason, maskedCount}>}
 */
async function call({ model, system, messages, maxTokens = 4000, tools, toolChoice, onDelta, signal, log }) {
  if (!config.anthropic.apiKey && !/127\.0\.0\.1|localhost/.test(config.anthropic.baseUrl)) {
    throw new Error('На сервере не задан ANTHROPIC_API_KEY');
  }
  const masked = maskMessages(messages);
  const body = { model, max_tokens: maxTokens, system, messages: masked.messages, stream: true };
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
      throw new Error('Нет связи с Anthropic API');
    }
    if (res.status === 429 || res.status === 529 || res.status >= 500) {
      const ra = Number(res.headers.get('retry-after'));
      await res.text().catch(() => {});
      if (attempt < 4) { await sleep(ra > 0 ? Math.min(ra, 60) * 1000 : 2000 * 2 ** (attempt - 1)); continue; }
      throw new Error(`Anthropic API перегружен (HTTP ${res.status})`);
    }
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      log && log.error({ status: res.status, body: t.slice(0, 500) }, 'anthropic error');
      let msg = `Anthropic API вернул ошибку ${res.status}`;
      try { const j = JSON.parse(t); if (j.error && j.error.message) msg += `: ${j.error.message}`; } catch { /* ignore */ }
      throw new Error(msg);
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
          throw new Error(`Anthropic stream error: ${(ev.error && ev.error.message) || 'unknown'}`);
        default:
          break;
      }
    }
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

module.exports = { call, serverMask, maskMessages };
