'use strict';
/**
 * Agent Studio v5 — Telegram.
 *
 * Бот (вебхук, привязка аккаунта по одноразовому коду), вход в Mini App по подписанному initData,
 * отправка артефактов в личный чат и уведомления о прогонах. Контракт — docs/API.md, раздел «Telegram».
 *
 * Модуль не хранит секретов сверх переданных ядром в ctx и никогда не пишет токен бота в логи.
 */
const crypto = require('crypto');

const TG_TIMEOUT_MS = 10_000;
const INIT_DATA_MAX_AGE_SEC = 3600;
const MAX_INIT_DATA_LEN = 8192;
const LINK_CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ23456789'; // [A-Z2-9]
const LINK_CODE_LEN = 10;
const LINK_CODE_TTL_MS = 10 * 60 * 1000;
const LINK_ATTEMPTS_MAX = 10; // неудачных попыток привязки с одного Telegram-аккаунта
const LINK_ATTEMPTS_WINDOW_MS = 15 * 60 * 1000;
const TG_DOCUMENT_MAX_BYTES = 45 * 1024 * 1024; // лимит Bot API — 50 МБ, оставляем запас
const APPROVAL_TTL_MS = 3600 * 1000; // кнопка «Утвердить» в уведомлении действует 1 час
const APPROVE_CONFIRM_TTL_MS = 10 * 60 * 1000; // подтверждение, запрошенное из Mini App, — 10 минут

const ARTIFACT_MIME = {
  md: 'text/markdown',
  html: 'text/html',
  yaml: 'application/yaml',
  csv: 'text/csv',
  txt: 'text/plain',
};

const TEXT = {
  linked: 'Готово, Telegram привязан к Agent Studio',
  openStudio: 'Открыть студию',
  linkHelp: 'Чтобы пользоваться студией из Telegram, привяжите аккаунт: откройте Agent Studio в браузере → Профиль → Привязать Telegram.',
  linkBadCode: 'Код привязки недействителен или устарел. Получите новый: откройте Agent Studio в браузере → Профиль → Привязать Telegram.',
  linkTooMany: 'Слишком много неудачных попыток привязки. Подождите 15 минут и получите новый код в профиле студии.',
  alreadyLinked: 'Telegram привязан к Agent Studio. Откройте студию кнопкой ниже или кнопкой «Студия» в меню чата.',
  unlinked: 'Telegram отвязан от Agent Studio. Чтобы снова получать уведомления, привяжите его в профиле студии.',
  notLinked: 'Telegram не привязан: откройте студию в браузере → Профиль → Привязать Telegram',
  caption: 'Версия с замаскированными данными. Реальные значения видны только в студии на вашем устройстве.',
  botOff: 'Telegram-бот не настроен на сервере: обратитесь к администратору студии',
  botUnavailable: 'Telegram-бот сейчас недоступен, попробуйте через минуту',
};

let botUsername = null;
const subscribedBuses = new WeakSet();
const linkAttempts = new Map(); // tg_user_id → { count, resetAt }

// ───────────────────────── утилиты ─────────────────────────

const sha256hex = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');

/** Сравнение строк за постоянное время (длины выравниваются хешированием). */
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const apiBase = () => (process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '');
const trimOrigin = (o) => String(o || '').replace(/\/+$/, '');
const json = (v) => { try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return null; } };
const strOrNull = (v) => (typeof v === 'string' && v ? v : null);

/** Текст для plain-text сообщения: без управляющих символов и bidi-переключателей, с ограничением длины. */
function plain(value, max = 300) {
  let t = String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f‎‏‪-‮⁦-⁩]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (t.length > max) t = `${t.slice(0, max - 1).trimEnd()}…`;
  return t;
}

function plural(n, one, few, many) {
  const n10 = n % 10;
  const n100 = n % 100;
  if (n10 === 1 && n100 !== 11) return one;
  if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return few;
  return many;
}

const money = (n) => (Number.isFinite(Number(n)) ? Number(n).toFixed(2).replace('.', ',') : '0,00');

function safeFileName(name, ext) {
  let s = String(name == null ? '' : name)
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (ext && s.toLowerCase().endsWith(`.${ext}`)) s = s.slice(0, -(ext.length + 1)).replace(/[.\s]+$/g, '');
  if (s.length > 100) s = s.slice(0, 100).trim();
  return s || 'artifact';
}

/** Inline-кнопка, открывающая Mini App. Telegram принимает только https-адреса — иначе без кнопки. */
function webAppMarkup(text, url) {
  if (!/^https:\/\//i.test(url)) return undefined;
  return { inline_keyboard: [[{ text, web_app: { url } }]] };
}

function logWarn(ctx, err, msg) {
  try {
    const log = ctx && ctx.log;
    if (log && typeof log.warn === 'function') {
      log.warn({ tgMethod: err && err.tgMethod, tgCode: err && err.tgCode, reason: err && err.message }, msg);
    }
  } catch { /* логирование не должно ронять сервер */ }
}

// ───────────────────────── Bot API ─────────────────────────

function tgError(method, description, code, token) {
  let safe = String(description || 'ошибка');
  if (token) safe = safe.split(token).join('***');
  const err = new Error(`Telegram ${method}: ${safe}`);
  err.tgMethod = method;
  err.tgCode = code || 0;
  err.tgDescription = safe;
  return err;
}

/**
 * Вызов метода Bot API. payload — объект (JSON) или FormData (multipart).
 * Возвращает result; при ошибке бросает Error без токена в тексте.
 */
async function tgCall(token, method, payload) {
  if (!token) throw tgError(method, 'бот не настроен', 0);
  const init = { method: 'POST', signal: AbortSignal.timeout(TG_TIMEOUT_MS) };
  if (payload instanceof FormData) {
    init.body = payload;
  } else {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(payload || {});
  }
  let res;
  try {
    res = await fetch(`${apiBase()}/bot${token}/${method}`, init);
  } catch (e) {
    const timeout = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    const cause = e && e.cause && (e.cause.code || e.cause.message);
    throw tgError(method, timeout ? 'нет ответа за 10 с' : `сеть недоступна${cause ? ` (${cause})` : ''}`, 0, token);
  }
  let data = null;
  try { data = await res.json(); } catch { /* не JSON */ }
  if (!res.ok || !data || data.ok !== true) {
    throw tgError(method, (data && data.description) || `HTTP ${res.status}`, (data && data.error_code) || res.status, token);
  }
  return data.result;
}

/** Отправка «в фоне»: ответ вебхуку не ждёт Telegram, ошибки только логируются. */
function sendLater(ctx, method, payload) {
  const token = ctx.config && ctx.config.botToken;
  return tgCall(token, method, payload).catch((err) => logWarn(ctx, err, `telegram: ${method} не выполнен`));
}

// ───────────────────────── initData ─────────────────────────

/**
 * Проверка Telegram.WebApp.initData по алгоритму Telegram:
 * data_check_string = отсортированные по ключу пары key=value (без hash), склеенные через \n;
 * secret_key = HMAC_SHA256(key="WebAppData", data=bot_token); hash = hex(HMAC_SHA256(secret_key, data_check_string)).
 */
function validateInitData(initData, botToken, maxAgeSec = INIT_DATA_MAX_AGE_SEC) {
  const fail = (reason) => ({ ok: false, reason });
  if (typeof initData !== 'string' || !initData) return fail('empty');
  if (initData.length > MAX_INIT_DATA_LEN) return fail('too_long');
  if (typeof botToken !== 'string' || !botToken) return fail('no_bot_token');

  let params;
  try { params = new URLSearchParams(initData); } catch { return fail('malformed'); }

  const hashes = params.getAll('hash');
  if (!hashes.length || !hashes[0]) return fail('no_hash');
  if (hashes.length > 1) return fail('malformed');
  const hash = hashes[0];
  if (!/^[0-9a-f]{64}$/i.test(hash)) return fail('bad_hash');

  const pairs = [];
  const seen = new Set();
  for (const [k, v] of params) {
    if (k === 'hash') continue;
    if (seen.has(k)) return fail('malformed'); // повтор ключа — признак подделки
    seen.add(k);
    pairs.push([k, v]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expected = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest();
  const given = Buffer.from(hash, 'hex');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return fail('bad_hash');

  const authDate = Number(params.get('auth_date'));
  if (!Number.isSafeInteger(authDate) || authDate <= 0) return fail('no_auth_date');
  const nowSec = Math.floor(Date.now() / 1000);
  if (nowSec - authDate > maxAgeSec) return fail('expired');
  if (authDate - nowSec > 300) return fail('auth_date_in_future');

  let u;
  try { u = JSON.parse(params.get('user') || ''); } catch { return fail('no_user'); }
  if (!u || typeof u !== 'object' || !Number.isSafeInteger(u.id) || u.id <= 0) return fail('no_user');

  return {
    ok: true,
    user: {
      id: u.id,
      username: strOrNull(u.username),
      first_name: strOrNull(u.first_name),
      last_name: strOrNull(u.last_name),
    },
    authDate,
    startParam: strOrNull(params.get('start_param')),
  };
}

/**
 * Для ядра (approve с via:"telegram"): initData свежий, подпись верна и принадлежит
 * Telegram-аккаунту, привязанному к userId. → { ok:true, user, authDate } | { ok:false, reason }
 */
function verifyInitDataForUser(ctx, userId, initData, maxAgeSec = INIT_DATA_MAX_AGE_SEC) {
  const v = validateInitData(initData, ctx && ctx.config && ctx.config.botToken, maxAgeSec);
  if (!v.ok) return v;
  const link = ctx.db.prepare('SELECT tg_user_id FROM telegram_links WHERE user_id = ?').get(userId);
  if (!link || Number(link.tg_user_id) !== v.user.id) return { ok: false, reason: 'user_mismatch' };
  return v;
}

// ───────────────────────── привязка ─────────────────────────

function generateLinkCode() {
  let s = '';
  for (let i = 0; i < LINK_CODE_LEN; i++) s += LINK_CODE_ALPHABET[crypto.randomInt(LINK_CODE_ALPHABET.length)];
  return s;
}

function attemptsExceeded(tgUserId) {
  const now = Date.now();
  for (const [k, v] of linkAttempts) if (v.resetAt <= now) linkAttempts.delete(k);
  const a = linkAttempts.get(tgUserId);
  return !!a && a.count >= LINK_ATTEMPTS_MAX;
}

function noteFailedAttempt(tgUserId) {
  const now = Date.now();
  const a = linkAttempts.get(tgUserId);
  if (!a || a.resetAt <= now) linkAttempts.set(tgUserId, { count: 1, resetAt: now + LINK_ATTEMPTS_WINDOW_MS });
  else a.count += 1;
}

/** Синхронно (better-sqlite3) проверяет код и записывает привязку; ответ боту уходит в фоне. */
function linkByCode(ctx, rawCode, msg) {
  const { db } = ctx;
  const from = msg.from;
  const chat = msg.chat;
  const origin = trimOrigin(ctx.config.origin);

  if (attemptsExceeded(from.id)) {
    sendLater(ctx, 'sendMessage', { chat_id: chat.id, text: TEXT.linkTooMany });
    return;
  }

  const code = String(rawCode || '').toUpperCase();
  let result = null;
  if (/^[A-Z2-9]{10}$/.test(code)) {
    const nowIso = new Date().toISOString();
    result = db.transaction(() => {
      const row = db.prepare('SELECT code_hash, user_id, expires_at, used_at FROM link_codes WHERE code_hash = ?').get(sha256hex(code));
      if (!row || row.used_at || !(Date.parse(row.expires_at) > Date.now())) return null;
      // Код одноразовый: гасим его до любых других проверок (условие used_at IS NULL — защита от гонки).
      const upd = db.prepare('UPDATE link_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL').run(nowIso, row.code_hash);
      if (upd.changes !== 1) return null;
      const user = db.prepare('SELECT id, status FROM users WHERE id = ?').get(row.user_id);
      if (!user || user.status !== 'active') return null;
      const prev = db.prepare('SELECT user_id FROM telegram_links WHERE tg_user_id = ? AND user_id <> ?').get(from.id, user.id);
      db.prepare('DELETE FROM telegram_links WHERE user_id = ? OR tg_user_id = ?').run(user.id, from.id);
      db.prepare('INSERT INTO telegram_links (user_id, tg_user_id, tg_username, chat_id, linked_at) VALUES (?, ?, ?, ?, ?)')
        .run(user.id, from.id, strOrNull(from.username), chat.id, nowIso);
      return { userId: user.id, replacedUserId: prev ? prev.user_id : null };
    })();
  }

  if (!result) {
    noteFailedAttempt(from.id);
    sendLater(ctx, 'sendMessage', { chat_id: chat.id, text: TEXT.linkBadCode });
    return;
  }

  linkAttempts.delete(from.id);
  try {
    if (result.replacedUserId) ctx.audit(result.replacedUserId, 'telegram.unlink', String(from.id), { reason: 'relinked' }, null);
    ctx.audit(result.userId, 'telegram.link', String(from.id), {}, null);
  } catch (err) { logWarn(ctx, err, 'telegram: запись аудита не удалась'); }

  sendLater(ctx, 'sendMessage', {
    chat_id: chat.id,
    text: TEXT.linked,
    reply_markup: webAppMarkup(TEXT.openStudio, `${origin}/tg/`),
  });
}

function replyStart(ctx, msg) {
  const origin = trimOrigin(ctx.config.origin);
  const linked = ctx.db.prepare(
    "SELECT 1 FROM telegram_links l JOIN users u ON u.id = l.user_id WHERE l.tg_user_id = ? AND u.status = 'active'",
  ).get(msg.from.id);
  if (linked) {
    sendLater(ctx, 'sendMessage', {
      chat_id: msg.chat.id,
      text: TEXT.alreadyLinked,
      reply_markup: webAppMarkup(TEXT.openStudio, `${origin}/tg/`),
    });
  } else {
    sendLater(ctx, 'sendMessage', { chat_id: msg.chat.id, text: TEXT.linkHelp });
  }
}

// ───────────────────────── утверждение плана в чате ─────────────────────────
// Утверждение из Telegram требует свежего действия владельца аккаунта: нажатия кнопки в чате бота.
// Это нажатие (callback_query) присылают серверы Telegram на вебхук с секретом — подделать его,
// имея только cookie сессии Mini App, нельзя. Кнопка одноразовая, привязана к прогону и версии плана.

const planHash = (planJson) => sha256hex(String(planJson || ''));

function createApproval(ctx, run, userId, removeSteps, ttlMs) {
  const nonce = crypto.randomBytes(18).toString('base64url'); // 24 символа: callback_data ≤ 64 байт
  const t = Date.now();
  ctx.db.prepare(`INSERT INTO tg_approvals(nonce_hash, run_id, user_id, plan_hash, remove_steps, created_at, expires_at)
    VALUES (?,?,?,?,?,?,?)`).run(sha256hex(nonce), run.id, userId, planHash(run.plan),
    removeSteps && removeSteps.length ? JSON.stringify(removeSteps) : null, new Date(t).toISOString(), new Date(t + ttlMs).toISOString());
  return nonce;
}

function approvalKeyboard(nonce, url) {
  const rows = [[
    { text: '✅ Утвердить план', callback_data: `ap:${nonce}` },
    { text: '✖ Не сейчас', callback_data: `rj:${nonce}` },
  ]];
  if (url) rows.push([{ text: 'Открыть план', web_app: { url } }]);
  return { inline_keyboard: rows };
}

/**
 * Запрос подтверждения из Mini App: бот присылает сообщение с кнопкой, утверждение — после нажатия.
 * @returns {Promise<{ok:boolean, reason?:string}>}
 */
async function requestApproval(ctx, { run, userId, removeSteps }) {
  const token = ctx.config && ctx.config.botToken;
  if (!token) return { ok: false, reason: TEXT.botOff };
  const link = ctx.db.prepare('SELECT chat_id FROM telegram_links WHERE user_id = ?').get(userId);
  if (!link) return { ok: false, reason: TEXT.notLinked };
  const nonce = createApproval(ctx, run, userId, removeSteps, APPROVE_CONFIRM_TTL_MS);
  const plan = json(run.plan) || {};
  const total = Array.isArray(plan.steps) ? plan.steps.length : 0;
  const n = total - (removeSteps ? removeSteps.length : 0);
  let text = `Подтвердите утверждение плана «${plain(run.title, 200)}»: ${n} ${plural(n, 'шаг', 'шага', 'шагов')}`;
  if (removeSteps && removeSteps.length) text += ` (убрано ${removeSteps.length})`;
  text += '.\nКнопка действует 10 минут.';
  await tgCall(token, 'sendMessage', { chat_id: link.chat_id, text, reply_markup: approvalKeyboard(nonce) });
  return { ok: true };
}

function answerCb(ctx, cq, text) {
  return sendLater(ctx, 'answerCallbackQuery', { callback_query_id: cq.id, text: String(text || '').slice(0, 190) });
}

async function handleCallback(ctx, cq) {
  const m = /^(ap|rj):([A-Za-z0-9_-]{16,64})$/.exec(String(cq.data || ''));
  if (!m || !cq.from || !Number.isSafeInteger(cq.from.id)) return answerCb(ctx, cq, '');
  const msg = cq.message;
  if (msg && msg.chat && msg.chat.type !== 'private') return answerCb(ctx, cq, 'Подтверждение возможно только в личном чате');
  const db = ctx.db;
  const row = db.prepare('SELECT * FROM tg_approvals WHERE nonce_hash = ?').get(sha256hex(m[2]));
  if (!row || row.used_at || Date.parse(row.expires_at) < Date.now()) return answerCb(ctx, cq, 'Кнопка устарела — откройте план в студии');
  const link = db.prepare(
    "SELECT l.tg_user_id FROM telegram_links l JOIN users u ON u.id = l.user_id WHERE l.user_id = ? AND u.status = 'active'",
  ).get(row.user_id);
  if (!link || Number(link.tg_user_id) !== Number(cq.from.id)) return answerCb(ctx, cq, 'Это подтверждение не для вашего аккаунта');
  const claimed = db.prepare('UPDATE tg_approvals SET used_at = ? WHERE nonce_hash = ? AND used_at IS NULL').run(new Date().toISOString(), row.nonce_hash);
  if (claimed.changes !== 1) return answerCb(ctx, cq, 'Кнопка уже использована');
  const clearKeyboard = (suffix) => {
    if (msg && msg.chat && msg.message_id) {
      sendLater(ctx, 'editMessageText', { chat_id: msg.chat.id, message_id: msg.message_id, text: `${plain(msg.text, 3500)}\n\n${suffix}` });
    }
  };
  if (m[1] === 'rj') { clearKeyboard('Отложено. Утвердить можно в студии.'); return answerCb(ctx, cq, 'Хорошо, план ждёт утверждения'); }
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(row.run_id);
  // права — на момент нажатия: роль могла смениться после отправки кнопки
  const user = db.prepare("SELECT id, role, status FROM users WHERE id = ? AND status = 'active'").get(row.user_id);
  if (!user || user.role === 'viewer' || !run || (run.user_id !== user.id && user.role !== 'admin')) {
    clearKeyboard('Утверждение недоступно: у вас больше нет прав на этот прогон.');
    return answerCb(ctx, cq, 'Нет прав на утверждение этого плана');
  }
  if (run.status !== 'awaiting_approval' || planHash(run.plan) !== row.plan_hash) {
    clearKeyboard('План уже изменился или утверждён.');
    return answerCb(ctx, cq, 'План изменился или уже утверждён — откройте его в студии');
  }
  try {
    await ctx.approveRun(run.id, row.user_id, row.remove_steps ? JSON.parse(row.remove_steps) : []);
    ctx.audit(row.user_id, 'run.approved', run.id, { via: 'telegram', confirmed: 'callback' }, null);
    clearKeyboard('✅ План утверждён, команда приступила к работе.');
    return answerCb(ctx, cq, 'План утверждён');
  } catch (err) {
    const text = err && err.status && err.status < 500 ? err.message : 'Не удалось утвердить план, попробуйте в студии';
    clearKeyboard(`Не утверждено: ${plain(text, 300)}`);
    return answerCb(ctx, cq, text);
  }
}

function handleUpdate(ctx, update) {
  if (update && typeof update === 'object' && update.callback_query) {
    Promise.resolve().then(() => handleCallback(ctx, update.callback_query))
      .catch((err) => logWarn(ctx, err, 'telegram: ошибка обработки нажатия кнопки'));
    return;
  }
  const msg = update && typeof update === 'object' ? update.message : null;
  if (!msg || typeof msg.text !== 'string') return;
  const { chat, from } = msg;
  // Только личный чат: привязка группы отправляла бы уведомления и файлы посторонним.
  if (!chat || chat.type !== 'private' || !from || from.is_bot) return;
  if (!Number.isSafeInteger(from.id) || !Number.isSafeInteger(chat.id)) return;

  const m = /^\/start(?:@[A-Za-z0-9_]+)?(?:\s+(\S+))?\s*$/.exec(msg.text.trim());
  if (m && m[1] && m[1].startsWith('link_')) {
    linkByCode(ctx, m[1].slice(5), msg);
    return;
  }
  replyStart(ctx, msg);
}

// ───────────────────────── уведомления ─────────────────────────

function planReadyText(run) {
  const title = plain(run.title, 200);
  const n = run.plan && Array.isArray(run.plan.steps) ? run.plan.steps.length : 0;
  let text = `План по задаче «${title}» готов: ${n} ${plural(n, 'шаг', 'шага', 'шагов')}`;
  if (run.estimate && run.estimate.lowUsd != null && run.estimate.highUsd != null) {
    text += `, оценка $${money(run.estimate.lowUsd)}–${money(run.estimate.highUsd)}`;
  }
  return `${text}\nУтвердите кнопкой ниже или откройте план, чтобы убрать шаги.`;
}

const doneText = (run) => `Готово: «${plain(run.title, 200)}», стоимость $${money(run.costUsd)}`;
const failedText = (run) => `Прогон «${plain(run.title, 200)}» остановлен: ${plain(run.error, 600) || 'причина не указана'}`;

const NOTIFY = {
  'run:plan_ready': { text: planReadyText, button: 'Открыть план' },
  'run:done': { text: doneText, button: 'Открыть результат' },
  'run:failed': { text: failedText, button: 'Открыть прогон' },
};

async function notifyRun(ctx, kind, payload) {
  const token = ctx.config && ctx.config.botToken;
  if (!token) return;
  const run = payload && payload.run;
  const userId = (payload && payload.userId) || (run && run.owner && run.owner.id);
  if (!run || run.id == null || !userId) return;
  const link = ctx.db.prepare(
    "SELECT l.chat_id FROM telegram_links l JOIN users u ON u.id = l.user_id WHERE l.user_id = ? AND u.status = 'active'",
  ).get(userId);
  if (!link) return;
  const spec = NOTIFY[kind];
  const url = `${trimOrigin(ctx.config.origin)}/tg/#run=${encodeURIComponent(String(run.id))}`;
  let markup = webAppMarkup(spec.button, url);
  if (kind === 'run:plan_ready' && ctx.approveRun) {
    // кнопка «Утвердить» прямо в чате — только для владельца прогона
    const raw = ctx.db.prepare("SELECT id, plan, user_id, status FROM runs WHERE id = ? AND status = 'awaiting_approval'").get(String(run.id));
    if (raw && raw.user_id === userId) markup = approvalKeyboard(createApproval(ctx, raw, userId, null, APPROVAL_TTL_MS), url);
  }
  await tgCall(token, 'sendMessage', {
    chat_id: link.chat_id,
    text: spec.text(run),
    link_preview_options: { is_disabled: true },
    reply_markup: markup,
  });
}

function subscribe(ctx) {
  const bus = ctx && ctx.bus;
  if (!bus || typeof bus.on !== 'function' || subscribedBuses.has(bus)) return;
  subscribedBuses.add(bus);
  for (const kind of Object.keys(NOTIFY)) {
    bus.on(kind, (payload) => {
      Promise.resolve()
        .then(() => notifyRun(ctx, kind, payload))
        .catch((err) => logWarn(ctx, err, `telegram: уведомление ${kind} не отправлено`));
    });
  }
  // Новый способ входа — владелец узнаёт сразу (если это не он, видно, что делать)
  bus.on('security:event', (e) => {
    Promise.resolve().then(async () => {
      const token = ctx.config && ctx.config.botToken;
      if (!token || !e || e.kind !== 'passkey_added') return;
      const link = ctx.db.prepare('SELECT chat_id FROM telegram_links WHERE user_id = ?').get(e.userId);
      if (!link) return;
      await tgCall(token, 'sendMessage', {
        chat_id: link.chat_id,
        text: `В Agent Studio добавлен новый вход по Face ID / отпечатку: «${plain(e.name, 60)}».\nЕсли это были не вы — смените пароль в профиле с отметкой «отозвать все устройства».`,
      });
    }).catch((err) => logWarn(ctx, err, 'telegram: уведомление о новом устройстве не отправлено'));
  });
}

// ───────────────────────── init / маршруты ─────────────────────────

/** Настройка бота при старте. Без токена — тихо выходит; ошибки Telegram только логируются. */
async function init(ctx) {
  const cfg = (ctx && ctx.config) || {};
  const token = cfg.botToken;
  if (!token) return;
  subscribe(ctx);

  try {
    const me = await tgCall(token, 'getMe');
    botUsername = me && typeof me.username === 'string' ? me.username : null;
  } catch (err) { logWarn(ctx, err, 'telegram: getMe не выполнен'); }

  const origin = trimOrigin(cfg.origin);
  if (!/^https:\/\//i.test(origin)) {
    logWarn(ctx, new Error('ORIGIN должен начинаться с https://'), 'telegram: вебхук и кнопка меню не настроены');
    return;
  }

  if (!cfg.webhookSecret || !/^[A-Za-z0-9_-]{1,256}$/.test(cfg.webhookSecret)) {
    logWarn(ctx, new Error('TELEGRAM_WEBHOOK_SECRET пуст или содержит символы кроме A-Z, a-z, 0-9, _ и -'), 'telegram: вебхук не настроен');
  } else {
    try {
      await tgCall(token, 'setWebhook', {
        url: `${origin}/tg/webhook`, // секрет — только в заголовке X-Telegram-Bot-Api-Secret-Token, не в пути (пути пишутся в журналы)
        secret_token: cfg.webhookSecret,
        allowed_updates: ['message', 'callback_query'],
      });
    } catch (err) { logWarn(ctx, err, 'telegram: setWebhook не выполнен'); }
  }

  try {
    await tgCall(token, 'setChatMenuButton', {
      menu_button: { type: 'web_app', text: 'Студия', web_app: { url: `${origin}/tg/` } },
    });
  } catch (err) { logWarn(ctx, err, 'telegram: setChatMenuButton не выполнен'); }
}

function getBotUsername() {
  return botUsername;
}

async function ensureBotUsername(ctx) {
  if (botUsername) return botUsername;
  try {
    const me = await tgCall(ctx.config.botToken, 'getMe');
    if (me && typeof me.username === 'string') botUsername = me.username;
  } catch (err) { logWarn(ctx, err, 'telegram: getMe не выполнен'); }
  return botUsername;
}

async function register(app, ctx) {
  const { db } = ctx;
  const cfg = () => ctx.config || {};
  const fail = (reply, status, code, message) => { ctx.sendError(reply, status, code, message); return reply; };
  if (cfg().botToken) subscribe(ctx);

  // Вебхук бота. Секрет сверяется по заголовку; Telegram-у всегда быстро отвечаем 200.
  const onWebhook = async (request, reply) => {
    const { botToken, webhookSecret } = cfg();
    if (!botToken || !webhookSecret
      || (request.params && request.params.secret !== undefined && !safeEqual(request.params.secret, webhookSecret))
      || !safeEqual(request.headers['x-telegram-bot-api-secret-token'], webhookSecret)) {
      return fail(reply, 404, 'not_found', 'Не найдено');
    }
    try {
      handleUpdate(ctx, request.body);
    } catch (err) {
      logWarn(ctx, err, 'telegram: ошибка обработки обновления');
    }
    return reply.code(200).send({ ok: true });
  };
  app.post('/tg/webhook', onWebhook);
  app.post('/tg/webhook/:secret', onWebhook); // старый адрес — до перерегистрации вебхука при старте

  // Вход в Mini App по initData. Сессии нет — CSRF не нужен; rate limit — на стороне ядра.
  app.post('/api/tg/auth', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
    const { botToken } = cfg();
    if (!botToken) return fail(reply, 503, 'internal', 'Вход через Telegram не настроен на сервере');
    const initData = request.body && request.body.initData;
    if (typeof initData !== 'string' || !initData) {
      return fail(reply, 400, 'validation', 'Не переданы данные Telegram: откройте мини-приложение из чата с ботом');
    }
    const v = validateInitData(initData, botToken, INIT_DATA_MAX_AGE_SEC);
    if (!v.ok) {
      return fail(reply, 401, 'unauthorized', v.reason === 'expired'
        ? 'Данные входа Telegram устарели: закройте и снова откройте мини-приложение'
        : 'Не удалось проверить подпись Telegram: откройте мини-приложение заново из чата с ботом');
    }
    const link = db.prepare('SELECT user_id, tg_username FROM telegram_links WHERE tg_user_id = ?').get(v.user.id);
    if (!link) return fail(reply, 403, 'forbidden', TEXT.notLinked);
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(link.user_id);
    if (!user || user.status !== 'active') {
      return fail(reply, 403, 'forbidden', 'Учётная запись отключена: обратитесь к администратору студии');
    }
    if ((v.user.username || null) !== (link.tg_username || null)) {
      db.prepare('UPDATE telegram_links SET tg_username = ? WHERE user_id = ?').run(v.user.username, user.id);
    }
    const ua = String(request.headers['user-agent'] || '').slice(0, 300);
    const { csrf } = await ctx.issueSession(reply, user.id, { via: 'telegram', ip: request.clientIp, ua });
    ctx.audit(user.id, 'telegram.auth', String(v.user.id), {}, request.clientIp);
    reply.header('cache-control', 'no-store');
    return { user: ctx.publicUser(user), csrf };
  });

  // Одноразовый код привязки (в БД — только sha256), 10 минут.
  // Привязка Telegram — новый способ входа: требует повторного подтверждения (step-up)
  app.post('/api/me/telegram/link', { preHandler: [ctx.requireUser, ...(ctx.stepup ? [ctx.stepup] : [])] }, async (request, reply) => {
    if (!cfg().botToken) return fail(reply, 503, 'internal', TEXT.botOff);
    const bot = await ensureBotUsername(ctx);
    if (!bot) return fail(reply, 503, 'internal', TEXT.botUnavailable);
    const userId = request.user.id;
    const code = generateLinkCode();
    const now = Date.now();
    const expiresAt = new Date(now + LINK_CODE_TTL_MS).toISOString();
    db.transaction(() => {
      // Действует только последний код пользователя; заодно чистим старьё.
      db.prepare('DELETE FROM link_codes WHERE (user_id = ? AND used_at IS NULL) OR expires_at < ?')
        .run(userId, new Date(now - 24 * 3600 * 1000).toISOString());
      db.prepare('INSERT INTO link_codes (code_hash, user_id, expires_at, used_at) VALUES (?, ?, ?, NULL)')
        .run(sha256hex(code), userId, expiresAt);
    })();
    ctx.audit(userId, 'telegram.link_code', null, { expiresAt }, request.clientIp);
    reply.header('cache-control', 'no-store');
    return { code, deepLink: `https://t.me/${bot}?start=link_${code}`, expiresAt };
  });

  app.delete('/api/me/telegram', { preHandler: ctx.requireUser }, async (request) => {
    const userId = request.user.id;
    const link = db.prepare('SELECT tg_user_id, chat_id FROM telegram_links WHERE user_id = ?').get(userId);
    db.prepare('DELETE FROM telegram_links WHERE user_id = ?').run(userId);
    if (ctx.revoked) ctx.revoked(); // потоки событий, открытые из Mini App, закрываются
    if (link) {
      ctx.audit(userId, 'telegram.unlink', String(link.tg_user_id), {}, request.clientIp);
      if (cfg().botToken) sendLater(ctx, 'sendMessage', { chat_id: link.chat_id, text: TEXT.unlinked });
    }
    return { ok: true };
  });

  // Артефакт (как он хранится на сервере — с масками) документом в личный чат.
  app.post('/api/tg/send-artifact', { preHandler: ctx.requireUser }, async (request, reply) => {
    const artifactId = request.body && request.body.artifactId;
    const idOk = (typeof artifactId === 'string' && artifactId.length > 0 && artifactId.length <= 200)
      || Number.isSafeInteger(artifactId);
    if (!idOk) return fail(reply, 400, 'validation', 'Не указан артефакт');
    const { botToken } = cfg();
    if (!botToken) return fail(reply, 503, 'internal', TEXT.botOff);

    const art = await ctx.getArtifactForUser(request.user, artifactId);
    if (!art) return fail(reply, 404, 'not_found', 'Артефакт не найден или нет доступа');
    const link = db.prepare('SELECT chat_id FROM telegram_links WHERE user_id = ?').get(request.user.id);
    if (!link) return fail(reply, 403, 'forbidden', TEXT.notLinked);

    const content = typeof art.content === 'string' ? art.content : (art.content == null ? '' : String(art.content));
    if (Buffer.byteLength(content, 'utf8') > TG_DOCUMENT_MAX_BYTES) {
      return fail(reply, 400, 'validation', 'Файл слишком большой для отправки в Telegram: скачайте его в веб-версии');
    }
    const kind = Object.prototype.hasOwnProperty.call(ARTIFACT_MIME, art.kind) ? art.kind : 'txt';
    const filename = `${safeFileName(art.name, kind)}.${kind}`;

    const form = new FormData();
    form.append('chat_id', String(link.chat_id));
    form.append('caption', TEXT.caption);
    form.append('document', new Blob([content], { type: `${ARTIFACT_MIME[kind]}; charset=utf-8` }), filename);
    try {
      await tgCall(botToken, 'sendDocument', form);
    } catch (err) {
      logWarn(ctx, err, 'telegram: sendDocument не выполнен');
      return fail(reply, 502, 'internal', err.tgCode === 403
        ? 'Бот не может написать вам: разблокируйте его в Telegram и попробуйте снова'
        : 'Telegram не принял файл, попробуйте позже');
    }
    ctx.audit(request.user.id, 'telegram.send_artifact', String(art.id != null ? art.id : artifactId), { name: plain(art.name, 200), kind }, request.clientIp);
    return { ok: true };
  });
}

module.exports = {
  validateInitData,
  verifyInitDataForUser,
  init,
  getBotUsername,
  register,
  requestApproval,
  handleUpdate,
  // для тестов
  _internal: { safeFileName, plural, money, planReadyText, doneText, failedText, generateLinkCode, linkAttempts },
};
