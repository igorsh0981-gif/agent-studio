'use strict';
// Мок Anthropic Messages API (stream) для локальных тестов без затрат.
// MOCK_PORT (4010), MOCK_REWORK=1 — первая приёмка каждого шага SA возвращает на доработку,
// MOCK_CR_REJECT=1 — ревьюер кода выносит «ОТКЛОНИТЬ», MOCK_DELAY_MS — задержка между кусками.
// Правила настоящего API, которые нарушал код, проверяются и здесь (400 с тем же текстом): принудительный
// вызов инструмента и отключение рассуждения у Opus 5.5, формат изображений. У Opus 5.5 ответ начинается
// с блока рассуждения, как у настоящей модели. Задача с «[мок: текстом]» — модель один раз отвечает
// текстом вместо инструмента.
const http = require('http');

const PORT = Number(process.env.MOCK_PORT) || 4010;
const DELAY = Number(process.env.MOCK_DELAY_MS || 5);
const reviewed = new Map();
let calls = 0;
// Последние запросы (для тестов): system и модель, не более 50
const requests = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sse(res, type, obj) { res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...obj })}\n\n`); }

function lastUserText(body) {
  const m = [...(body.messages || [])].reverse().find((x) => x.role === 'user');
  if (!m) return '';
  return typeof m.content === 'string' ? m.content : (m.content || []).map((b) => b.text || '').join('\n');
}
function systemText(body) {
  return Array.isArray(body.system) ? body.system.map((b) => b.text).join('\n') : String(body.system || '');
}

function makePlan(task) {
  const allowedMatch = task.match(/ТОЛЬКО агентов: ([a-z, ]+)/);
  const allowed = allowedMatch ? allowedMatch[1].split(',').map((s) => s.trim()) : null;
  const want = ['ba', 'sa', 'ui', 'dev', 'qa', 'cr', 'doc'].filter((a) => !allowed || allowed.includes(a));
  const steps = [];
  const add = (agent, title, deps) => { if (want.includes(agent)) steps.push({ id: `s${steps.length + 1}`, agent, title, instructions: `Сделай: ${title}`, dependsOn: deps.filter((d) => steps.some((s) => s.id === d)), artifacts: [title], criteria: [`${title} готово`] }); };
  add('ba', 'Требования', []);
  add('sa', 'Контракты API', ['s1']);
  add('ui', 'Прототип экрана', ['s1']);
  const devId = `s${steps.length + 1}`;
  add('dev', 'Код', [steps.find((s) => s.agent === 'sa') ? steps.find((s) => s.agent === 'sa').id : 's1']);
  add('qa', 'Тесты', [devId]);
  add('cr', 'Ревью кода', [devId]);
  add('doc', 'Протокол согласования', ['s2']);
  return { title: 'Мок: ' + (task.match(/<task>\n([^\n]{0,60})/) || [, 'задача'])[1], summary: 'Мок-план для теста', excluded: [{ agent: 'arch', reason: 'Новых сервисов нет' }], steps };
}

function agentReply(sys, user) {
  const tokens = [...new Set((user.match(/\[[A-ZА-ЯЁ]+(?:-S?\d+)?\]/g) || []))].join(', ');
  const task = (user.match(/<task>\n([\s\S]*?)\n<\/task>/) || [, ''])[1];
  const head = `## Результат\n\nЗадача, как её видит модель: ${task}\n\nЗамаскированные значения из задачи: ${tokens || 'нет'}.\n\n`;
  if (/UI-дизайнер/.test(sys)) return head + 'Экран блокировки карты.\n\n```html\n<!doctype html><html><body><h1>Прототип</h1><script>document.body.append(" ok")</script></body></html>\n```\n';
  if (/Системный аналитик/.test(sys)) return head + '```yaml\nopenapi: 3.0.3\ninfo: { title: Cards, version: 1.0.0 }\npaths: {}\n```\n';
  if (/Ревьюер кода/.test(sys)) return head + 'Замечаний 🔴: ' + (process.env.MOCK_CR_REJECT ? '1' : '0') + '\n\nВердикт: ' + (process.env.MOCK_CR_REJECT ? 'ОТКЛОНИТЬ' : 'СОГЛАСОВАТЬ С ЗАМЕЧАНИЯМИ');
  if (/JARVIS/.test(sys) && /итоговое резюме/i.test(user)) return '## Итог\n\nВсё готово (мок).';
  return head + 'Текст артефакта (мок).\n\n- пункт 1\n- пункт 2\n';
}

const noToolOnce = new Set();

/** Проверки настоящего API (по документации моделей 5.5); null — запрос допустим. */
function validate(body) {
  const always = /opus-5-5|fable|mythos/.test(String(body.model || ''));
  const tc = body.tool_choice;
  if (always && tc && (tc.type === 'tool' || tc.type === 'any')) return 'tool_choice: type "tool" and "any" are not supported for this model.';
  if (always && body.thinking && body.thinking.type === 'disabled') return '"thinking.type.disabled" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort" to control thinking behavior.';
  if (always && body.thinking && body.thinking.type === 'enabled') return '"thinking.type.enabled" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort" to control thinking behavior.';
  if (tc && tc.type === 'tool' && !(body.tools || []).some((t) => t.name === tc.name)) return 'tool_choice.name: tool not found';
  if (!Number.isInteger(body.max_tokens) || body.max_tokens < 1) return 'max_tokens: must be a positive integer';
  if (!Array.isArray(body.messages) || !body.messages.length) return 'messages: at least one message is required';
  for (const [i, m] of body.messages.entries()) {
    const content = Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content) }];
    for (const [j, b] of content.entries()) {
      if (b.type === 'text' && !String(b.text || '').trim()) return `messages.${i}.content.${j}.text: text content blocks must be non-empty`;
      if (b.type === 'image') {
        const src = b.source || {};
        if (src.type !== 'base64' || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(src.media_type)) return `messages.${i}.content.${j}.image.source: invalid image source`;
        const buf = Buffer.from(String(src.data || ''), 'base64');
        const png = buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        const jpg = buf[0] === 0xff && buf[1] === 0xd8;
        if ((src.media_type === 'image/png' && !png) || (src.media_type === 'image/jpeg' && !jpg)) return `messages.${i}.content.${j}.image.source.base64: The image was specified using the ${src.media_type} media type, but does not appear to be a valid image of that type`;
      }
    }
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) { res.writeHead(404); return res.end(); }
  let raw = '';
  for await (const c of req) raw += c;
  const body = JSON.parse(raw);
  calls++;
  const images = (body.messages || []).reduce((n, m) => n + (Array.isArray(m.content) ? m.content.filter((b) => b && b.type === 'image').length : 0), 0);
  requests.push({ model: body.model, system: systemText(body), maxTokens: body.max_tokens, images, user: lastUserText(body).slice(0, 2000) });
  if (requests.length > 50) requests.shift();
  if (process.env.MOCK_FAIL_EVERY && calls % Number(process.env.MOCK_FAIL_EVERY) === 0) { res.writeHead(529); return res.end('{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'); }
  const invalid = validate(body);
  if (invalid) {
    res.writeHead(400, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: invalid } }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const usage = { input_tokens: 1200, output_tokens: 0, cache_read_input_tokens: 800, cache_creation_input_tokens: 0 };
  sse(res, 'message_start', { message: { id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, content: [], usage } });
  const user = lastUserText(body);
  // Инструмент модель выбирает сама (auto): план или приёмка — по объявленным инструментам
  const names = (body.tools || []).map((t) => t.name);
  let tool = (body.tool_choice && body.tool_choice.name) || (names.includes('submit_plan') ? 'submit_plan' : names.includes('review_step') ? 'review_step' : null);
  const textKey = /\[мок: текстом\]/.test(user) && tool ? user.slice(0, 200) : null;
  if (textKey && !noToolOnce.has(textKey)) { noToolOnce.add(textKey); tool = null; }
  let idx = 0;
  if (/opus-5-5/.test(String(body.model))) { // рассуждение всегда включено: пустой блок thinking с подписью
    sse(res, 'content_block_start', { index: idx, content_block: { type: 'thinking', thinking: '', signature: '' } });
    sse(res, 'content_block_delta', { index: idx, delta: { type: 'signature_delta', signature: 'mock-signature' } });
    sse(res, 'content_block_stop', { index: idx });
    idx++;
  }
  if (tool) {
    let input;
    if (tool === 'submit_plan') input = makePlan(user);
    else {
      const step = (user.match(/Шаг «([^»]+)»/) || [, '?'])[1];
      const firstSa = process.env.MOCK_REWORK && /Контракты/.test(step) && !reviewed.has(step + user.length % 7);
      if (firstSa) reviewed.set(step + user.length % 7, true);
      input = firstSa ? { accepted: false, remarks: ['Нет кода ошибки 409'], summary: 'Не хватает ошибок' } : { accepted: true, remarks: [], summary: `${step} принят` };
    }
    sse(res, 'content_block_start', { index: idx, content_block: { type: 'tool_use', id: 'toolu_mock', name: tool, input: {} } });
    const js = JSON.stringify(input);
    for (let i = 0; i < js.length; i += 40) { sse(res, 'content_block_delta', { index: idx, delta: { type: 'input_json_delta', partial_json: js.slice(i, i + 40) } }); await sleep(DELAY); }
    sse(res, 'content_block_stop', { index: idx });
    sse(res, 'message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 300 } });
  } else {
    const text = textKey ? 'Вот план: сначала требования, потом контракты.' : agentReply(systemText(body), user);
    sse(res, 'content_block_start', { index: idx, content_block: { type: 'text', text: '' } });
    for (let i = 0; i < text.length; i += 24) { sse(res, 'content_block_delta', { index: idx, delta: { type: 'text_delta', text: text.slice(i, i + 24) } }); await sleep(DELAY); }
    sse(res, 'content_block_stop', { index: idx });
    sse(res, 'message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 900 } });
  }
  sse(res, 'message_stop', {});
  res.end();
});

if (require.main === module) server.listen(PORT, '127.0.0.1', () => console.log(`mock anthropic on http://127.0.0.1:${PORT}`));
module.exports = { server, requests };
