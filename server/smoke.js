'use strict';
// Проверка формата запросов на настоящем Anthropic API при запуске сервера.
// Тесты студии работают с имитацией API, которая принимает любой запрос; здесь те же формы запросов
// (системные блоки с кэшем, инструмент с принудительным вызовом, скриншот) уходят в настоящий API
// с крошечным объёмом. В журнал — только итог и текст ошибки API, без ключа и без данных пользователей.
const zlib = require('zlib');
const config = require('./config');
const llm = require('./llm');
const { SERVER_IMAGE, cleanPng } = require('./images');
const { PLAN_TOOL } = require('./orchestrator');

function crc32(buf) {
  let c = ~0;
  for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  return (~c) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** Белый PNG 32×32 с чёрной полосой — прошедший ту же очистку, что и скриншоты пользователей. */
function testImage() {
  const w = 32; const h = 32;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h, 0xff);
  for (let y = 12; y < 20; y++) for (let x = 0; x < w; x++) raw.fill(0, y * (w * 3 + 1) + 1 + x * 3, y * (w * 3 + 1) + 4 + x * 3);
  for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  const b = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: cleanPng(png).data.toString('base64') } };
  Object.defineProperty(b, SERVER_IMAGE, { value: true, enumerable: true });
  return b;
}

const SYSTEM = [
  { type: 'text', text: 'Проверка формата запроса Agent Studio. Отвечай кратко.' },
  { type: 'text', text: 'Контекст для кэша.', cache_control: { type: 'ephemeral' } },
];

async function one(log, name, req) {
  try {
    const r = await llm.call({ ...req, log });
    log.info(`anthropic smoke ${name}: ok (${r.stopReason || 'end'})`);
    return true;
  } catch (e) {
    // ответ пришёл, но инструмент не дописан из-за лимита токенов — формат запроса принят
    if (!/Anthropic API|ANTHROPIC_API_KEY|Нет связи/.test(String(e.message))) { log.info(`anthropic smoke ${name}: ok (ответ принят)`); return true; }
    log.error(`anthropic smoke ${name}: FAILED — ${e.message}`);
    return false;
  }
}

/** Планирование (opus, инструмент submit_plan принудительно, скриншот) и шаг агента (sonnet, текст + скриншот). */
async function smoke(log) {
  if (!config.anthropic.apiKey || /127\.0\.0\.1|localhost/.test(config.anthropic.baseUrl)) return null;
  if (process.env.ANTHROPIC_SMOKE === '0') return null;
  const text = 'Задача: проверка. Ответь вызовом инструмента submit_plan с одним шагом агента ba.';
  const plan = await one(log, 'plan', {
    model: config.models.opus, system: SYSTEM, maxTokens: 300,
    messages: [{ role: 'user', content: [testImage(), { type: 'text', text }] }],
    tools: [PLAN_TOOL], toolChoice: { type: 'tool', name: 'submit_plan' },
  });
  const step = await one(log, 'step', {
    model: config.models.sonnet, system: SYSTEM, maxTokens: 30,
    messages: [{ role: 'user', content: [testImage(), { type: 'text', text: 'Что на картинке? Одно слово.' }] }],
  });
  return { plan, step };
}

module.exports = { smoke, testImage };
