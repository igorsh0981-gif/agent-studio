'use strict';
// Тесты server/telegram.js: проверка initData, настройка бота, вебхук привязки, вход Mini App,
// отправка артефакта и уведомления. Bot API подменяется локальным HTTP-сервером (TELEGRAM_API_BASE).
const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const Database = require('better-sqlite3');
const Fastify = require('fastify');

const MODULE_PATH = require.resolve('../server/telegram');
const BOT_TOKEN = '123456789:AAE-test_token-for-agent-studio';
const SECRET = 'hook_Secret-42';
const ORIGIN = 'https://studio.example';

/** Свежий экземпляр модуля (у него есть состояние: имя бота, подписки, счётчики попыток). */
function freshModule() {
  delete require.cache[MODULE_PATH];
  return require(MODULE_PATH);
}

/** initData, подписанный по алгоритму Telegram; значения кодируются как в клиентах Telegram (%20 и т. п.). */
function signInitData(fields, token = BOT_TOKEN) {
  const entries = Object.entries(fields).map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : String(v)]);
  const dcs = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  const hash = crypto.createHmac('sha256', secret).update(dcs).digest('hex');
  return [...entries, ['hash', hash]].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
}

const nowSec = () => Math.floor(Date.now() / 1000);
const tgUser = (id, extra = {}) => ({ id, first_name: 'Игорь', last_name: 'Ш.', username: `user${id}`, language_code: 'ru', ...extra });
const initDataFor = (id, extra = {}) => signInitData({
  query_id: 'AAHdF6IQAAAAAN0XohDhrOrc',
  user: tgUser(id),
  auth_date: nowSec(),
  signature: 'c2lnbmF0dXJl',
  ...extra,
});

async function waitFor(fn, ms = 2000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('waitFor: не дождались');
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Заглушка Bot API: пишет все вызовы, умеет отвечать ошибкой на заданный метод. */
function startTelegramStub() {
  const stub = { calls: [], failures: new Map() };
  stub.server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks);
      const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url);
      const contentType = req.headers['content-type'] || '';
      const call = { token: m && m[1], method: m && m[2], contentType, body: null, form: null };
      if (contentType.startsWith('application/json')) call.body = JSON.parse(raw.toString('utf8') || '{}');
      if (contentType.startsWith('multipart/form-data')) {
        call.form = await new Response(raw, { headers: { 'content-type': contentType } }).formData();
      }
      stub.calls.push(call);
      const failure = stub.failures.get(call.method);
      if (failure) {
        res.writeHead(failure.code, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error_code: failure.code, description: failure.description }));
        return;
      }
      let result = true;
      if (call.method === 'getMe') result = { id: 42, is_bot: true, first_name: 'Agent Studio', username: 'agent_studio_bot' };
      if (call.method === 'sendMessage' || call.method === 'sendDocument') result = { message_id: stub.calls.length };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result }));
    });
  });
  stub.of = (method) => stub.calls.filter((c) => c.method === method);
  stub.reset = () => { stub.calls.length = 0; stub.failures.clear(); };
  return new Promise((resolve) => {
    stub.server.listen(0, '127.0.0.1', () => {
      stub.url = `http://127.0.0.1:${stub.server.address().port}`;
      resolve(stub);
    });
  });
}

function createCtx(config = {}) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, name TEXT, role TEXT, status TEXT, created_at TEXT);
    CREATE TABLE telegram_links (user_id TEXT PRIMARY KEY, tg_user_id INTEGER UNIQUE NOT NULL, tg_username TEXT,
      chat_id INTEGER NOT NULL, linked_at TEXT NOT NULL);
    CREATE TABLE link_codes (code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT);
  `);
  const addUser = db.prepare("INSERT INTO users VALUES (?, ?, ?, ?, ?, '2026-12-01T00:00:00.000Z')");
  addUser.run('u1', 'igor@example.uz', 'Игорь Ш.', 'admin', 'active');
  addUser.run('u2', 'ba@example.uz', 'Аналитик', 'member', 'active');
  addUser.run('u3', 'old@example.uz', 'Бывший', 'member', 'disabled');

  const artifacts = new Map([
    ['a1', { id: 'a1', runId: 'r1', name: 'Требования BA', kind: 'md', content: '# Требования\nКарта [КАРТА-1] блокируется' }],
    ['a2', { id: 'a2', runId: 'r1', name: 'openapi.yaml', kind: 'yaml', content: 'openapi: 3.0.3\n' }],
  ]);
  const ctx = {
    config: { botToken: BOT_TOKEN, webhookSecret: SECRET, origin: ORIGIN, isProd: false, ...config },
    db,
    warns: [],
    audits: [],
    sessions: [],
    bus: new EventEmitter(),
  };
  ctx.log = { warn: (...a) => ctx.warns.push(a), info() {}, error() {}, debug() {} };
  ctx.requireUser = async (request, reply) => {
    const id = request.headers['x-test-user'];
    const u = id ? db.prepare('SELECT * FROM users WHERE id = ?').get(id) : null;
    if (!u) return reply.code(401).send({ error: { code: 'unauthorized', message: 'Нужен вход' } });
    request.user = u;
  };
  ctx.issueSession = (reply, userId, meta) => {
    ctx.sessions.push({ userId, meta });
    reply.header('set-cookie', 'sid=test-session; HttpOnly; SameSite=Strict');
    return { csrf: `csrf-${userId}` };
  };
  ctx.publicUser = (u) => ({
    id: u.id, email: u.email, name: u.name, role: u.role, status: u.status,
    telegramLinked: !!db.prepare('SELECT 1 FROM telegram_links WHERE user_id = ?').get(u.id),
  });
  ctx.getArtifactForUser = (user, id) => (user.status === 'active' && artifacts.get(id)) || null;
  ctx.audit = (userId, action, target, details, ip) => ctx.audits.push({ userId, action, target, details, ip });
  ctx.sendError = (reply, status, code, message) => reply.code(status).send({ error: { code, message } });
  return ctx;
}

let stub;
before(async () => {
  stub = await startTelegramStub();
  process.env.TELEGRAM_API_BASE = stub.url;
});
after(async () => {
  delete process.env.TELEGRAM_API_BASE;
  await new Promise((r) => stub.server.close(r));
});

// ───────────────────────── validateInitData ─────────────────────────

describe('validateInitData', () => {
  const { validateInitData } = freshModule();

  test('валидная подпись: пользователь, auth_date и start_param', () => {
    const authDate = nowSec() - 10;
    const initData = signInitData({
      query_id: 'AAHdF6IQAAAAAN0XohDhrOrc',
      user: tgUser(777, { first_name: 'Игорь Евгеньевич', username: 'igor_sh' }),
      auth_date: authDate,
      start_param: 'run_abc',
      signature: 'c2lnbmF0dXJl',
    });
    const r = validateInitData(initData, BOT_TOKEN);
    assert.equal(r.ok, true, r.reason);
    assert.deepEqual(r.user, { id: 777, username: 'igor_sh', first_name: 'Игорь Евгеньевич', last_name: 'Ш.' });
    assert.equal(r.authDate, authDate);
    assert.equal(r.startParam, 'run_abc');
  });

  test('неверный hash', () => {
    const initData = initDataFor(777).replace(/hash=[0-9a-f]+/, `hash=${'ab'.repeat(32)}`);
    assert.deepEqual(validateInitData(initData, BOT_TOKEN), { ok: false, reason: 'bad_hash' });
  });

  test('подмена поля после подписи', () => {
    const initData = initDataFor(777);
    const forgedUser = initData.replace(encodeURIComponent('"id":777'), encodeURIComponent('"id":1'));
    assert.notEqual(forgedUser, initData);
    assert.equal(validateInitData(forgedUser, BOT_TOKEN).reason, 'bad_hash');
    const forgedDate = initData.replace(/auth_date=\d+/, `auth_date=${nowSec() + 1}`);
    assert.equal(validateInitData(forgedDate, BOT_TOKEN).reason, 'bad_hash');
    const added = `${initData}&start_param=run_x`;
    assert.equal(validateInitData(added, BOT_TOKEN).reason, 'bad_hash');
  });

  test('подпись другим токеном бота', () => {
    const initData = signInitData({ user: tgUser(777), auth_date: nowSec() }, '987654:OTHER');
    assert.equal(validateInitData(initData, BOT_TOKEN).reason, 'bad_hash');
  });

  test('просроченный auth_date', () => {
    const initData = initDataFor(777, { auth_date: nowSec() - 3700 });
    assert.deepEqual(validateInitData(initData, BOT_TOKEN), { ok: false, reason: 'expired' });
    assert.equal(validateInitData(initData, BOT_TOKEN, 7200).ok, true);
    const fresh = initDataFor(777, { auth_date: nowSec() - 120 });
    assert.equal(validateInitData(fresh, BOT_TOKEN, 60).reason, 'expired');
  });

  test('нет hash', () => {
    const initData = initDataFor(777).replace(/&hash=[0-9a-f]+/, '');
    assert.deepEqual(validateInitData(initData, BOT_TOKEN), { ok: false, reason: 'no_hash' });
  });

  test('пустые и странные входные данные', () => {
    assert.equal(validateInitData('', BOT_TOKEN).ok, false);
    assert.equal(validateInitData(undefined, BOT_TOKEN).ok, false);
    assert.equal(validateInitData(initDataFor(777), '').reason, 'no_bot_token');
    assert.equal(validateInitData('x'.repeat(10000), BOT_TOKEN).reason, 'too_long');
    const dup = `${initDataFor(777)}&user=${encodeURIComponent(JSON.stringify(tgUser(1)))}`;
    assert.equal(validateInitData(dup, BOT_TOKEN).reason, 'malformed');
    const noUser = signInitData({ auth_date: nowSec() });
    assert.equal(validateInitData(noUser, BOT_TOKEN).reason, 'no_user');
  });
});

// ───────────────────────── init ─────────────────────────

describe('init', () => {
  beforeEach(() => stub.reset());

  test('без токена — тихо выходит, вызовов Telegram нет', async () => {
    const tg = freshModule();
    const ctx = createCtx({ botToken: '' });
    await tg.init(ctx);
    assert.equal(stub.calls.length, 0);
    assert.equal(tg.getBotUsername(), null);
    assert.equal(ctx.bus.listenerCount('run:done'), 0);
  });

  test('getMe, setWebhook с секретом, кнопка меню web_app', async () => {
    const tg = freshModule();
    const ctx = createCtx();
    await tg.init(ctx);
    assert.equal(tg.getBotUsername(), 'agent_studio_bot');
    assert.deepEqual(stub.calls.map((c) => c.method), ['getMe', 'setWebhook', 'setChatMenuButton']);
    assert.ok(stub.calls.every((c) => c.token === BOT_TOKEN));
    const hook = stub.of('setWebhook')[0].body;
    assert.equal(hook.url, `${ORIGIN}/tg/webhook`);
    assert.equal(hook.secret_token, SECRET);
    assert.deepEqual(hook.allowed_updates, ['message', 'callback_query']);
    assert.deepEqual(stub.of('setChatMenuButton')[0].body, {
      menu_button: { type: 'web_app', text: 'Студия', web_app: { url: `${ORIGIN}/tg/` } },
    });
    assert.equal(ctx.bus.listenerCount('run:plan_ready'), 1);
    await tg.init(ctx); // повторный вызов не дублирует подписки
    assert.equal(ctx.bus.listenerCount('run:plan_ready'), 1);
  });

  test('ошибка Telegram логируется, сервер не падает, токен не попадает в лог', async () => {
    const tg = freshModule();
    const ctx = createCtx();
    stub.failures.set('setWebhook', { code: 400, description: `Bad Request: bad webhook for ${BOT_TOKEN}` });
    await assert.doesNotReject(tg.init(ctx));
    assert.equal(stub.of('setChatMenuButton').length, 1);
    assert.ok(ctx.warns.length >= 1);
    assert.ok(!JSON.stringify(ctx.warns).includes(BOT_TOKEN));
  });
});

// ───────────────────────── маршруты ─────────────────────────

describe('маршруты', () => {
  let tg;
  let ctx;
  let app;

  before(async () => {
    tg = freshModule();
    ctx = createCtx();
    app = Fastify({ logger: false });
    await tg.register(app, ctx);
    await app.ready();
  });
  after(() => app.close());
  beforeEach(() => stub.reset());

  const webhook = (update, { secret = SECRET, header = SECRET } = {}) => app.inject({
    method: 'POST',
    url: `/tg/webhook/${secret}`,
    headers: header === null ? {} : { 'x-telegram-bot-api-secret-token': header },
    payload: update,
  });
  let updateId = 1000;
  const startMsg = (tgId, text, chatType = 'private') => ({
    update_id: ++updateId,
    message: {
      message_id: updateId,
      date: nowSec(),
      from: { id: tgId, is_bot: false, first_name: 'Игорь', username: `user${tgId}` },
      chat: { id: chatType === 'private' ? tgId : -100500, type: chatType },
      text,
    },
  });
  const newCode = async (userId = 'u1') => {
    const res = await app.inject({ method: 'POST', url: '/api/me/telegram/link', headers: { 'x-test-user': userId }, payload: {} });
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  };
  const linkOf = (userId) => ctx.db.prepare('SELECT * FROM telegram_links WHERE user_id = ?').get(userId);

  test('код привязки: нужен вход, 10 символов [A-Z2-9], в БД только sha256, срок 10 минут', async () => {
    const anon = await app.inject({ method: 'POST', url: '/api/me/telegram/link', payload: {} });
    assert.equal(anon.statusCode, 401);

    const t0 = Date.now();
    const body = await newCode('u1');
    assert.match(body.code, /^[A-Z2-9]{10}$/);
    assert.equal(body.deepLink, `https://t.me/agent_studio_bot?start=link_${body.code}`);
    const ttl = Date.parse(body.expiresAt) - t0;
    assert.ok(ttl > 9.5 * 60e3 && ttl <= 10 * 60e3 + 1000, `ttl=${ttl}`);

    const rows = ctx.db.prepare('SELECT * FROM link_codes WHERE user_id = ?').all('u1');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].code_hash, crypto.createHash('sha256').update(body.code).digest('hex'));
    assert.ok(!JSON.stringify(rows).includes(body.code));

    const second = await newCode('u1'); // новый код гасит прежний неиспользованный
    assert.notEqual(second.code, body.code);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM link_codes WHERE user_id = ? AND used_at IS NULL').get('u1').n, 1);
  });

  test('неверный секрет вебхука → 404 и никаких действий', async () => {
    const { code } = await newCode('u1');
    const update = startMsg(777, `/start link_${code}`);
    assert.equal((await webhook(update, { secret: 'wrong', header: SECRET })).statusCode, 404);
    assert.equal((await webhook(update, { secret: SECRET, header: 'wrong' })).statusCode, 404);
    assert.equal((await webhook(update, { secret: SECRET, header: null })).statusCode, 404);
    assert.equal((await webhook(update, { secret: 'wrong', header: 'wrong' })).statusCode, 404);
    assert.equal(linkOf('u1'), undefined);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(stub.of('sendMessage').length, 0);
  });

  test('/start link_<code> привязывает Telegram, код гасится, аудит и ответ с кнопкой web_app', async () => {
    const { code } = await newCode('u1');
    const res = await webhook(startMsg(777, `/start link_${code}`));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { ok: true });

    const link = linkOf('u1');
    assert.equal(link.tg_user_id, 777);
    assert.equal(link.chat_id, 777);
    assert.equal(link.tg_username, 'user777');
    const codeRow = ctx.db.prepare('SELECT used_at FROM link_codes WHERE code_hash = ?')
      .get(crypto.createHash('sha256').update(code).digest('hex'));
    assert.ok(codeRow.used_at);
    assert.ok(ctx.audits.some((a) => a.userId === 'u1' && a.action === 'telegram.link' && a.target === '777'));

    const msg = await waitFor(() => stub.of('sendMessage')[0]);
    assert.equal(msg.body.chat_id, 777);
    assert.equal(msg.body.text, 'Готово, Telegram привязан к Agent Studio');
    assert.equal(msg.body.parse_mode, undefined);
    assert.deepEqual(msg.body.reply_markup, {
      inline_keyboard: [[{ text: 'Открыть студию', web_app: { url: `${ORIGIN}/tg/` } }]],
    });

    // повторное использование того же кода другим аккаунтом не работает
    stub.reset();
    const again = await webhook(startMsg(888, `/start link_${code}`));
    assert.equal(again.statusCode, 200);
    assert.equal(ctx.db.prepare('SELECT * FROM telegram_links WHERE tg_user_id = 888').get(), undefined);
    assert.equal(linkOf('u1').tg_user_id, 777);
    const refusal = await waitFor(() => stub.of('sendMessage')[0]);
    assert.equal(refusal.body.chat_id, 888);
    assert.match(refusal.body.text, /недействителен или устарел/);
  });

  test('просроченный и неизвестный коды не привязывают', async () => {
    const expired = 'ABCDEFGH23';
    ctx.db.prepare('INSERT INTO link_codes (code_hash, user_id, expires_at, used_at) VALUES (?, ?, ?, NULL)')
      .run(crypto.createHash('sha256').update(expired).digest('hex'), 'u2', new Date(Date.now() - 1000).toISOString());
    await webhook(startMsg(4242, `/start link_${expired}`));
    await webhook(startMsg(4242, '/start link_ZZZZZZZZZZ'));
    await webhook(startMsg(4242, '/start link_<script>'));
    assert.equal(linkOf('u2'), undefined);
    await waitFor(() => stub.of('sendMessage').length === 3);
    assert.ok(stub.of('sendMessage').every((c) => /недействителен/.test(c.body.text)));
  });

  test('привязка из группового чата игнорируется', async () => {
    const { code } = await newCode('u2');
    const res = await webhook(startMsg(5151, `/start link_${code}`, 'group'));
    assert.equal(res.statusCode, 200);
    assert.equal(linkOf('u2'), undefined);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM link_codes WHERE user_id = ? AND used_at IS NULL').get('u2').n, 1);
  });

  test('/start без кода: привязанному — кнопка студии, остальным — инструкция', async () => {
    await webhook(startMsg(777, '/start'));
    const linked = await waitFor(() => stub.of('sendMessage')[0]);
    assert.equal(linked.body.reply_markup.inline_keyboard[0][0].web_app.url, `${ORIGIN}/tg/`);
    stub.reset();
    await webhook(startMsg(555, '/start'));
    const help = await waitFor(() => stub.of('sendMessage')[0]);
    assert.match(help.body.text, /Профиль → Привязать Telegram/);
    assert.equal(help.body.reply_markup, undefined);
  });

  test('/api/tg/auth: непривязанный → 403, плохая подпись → 401, привязанный → сессия via telegram', async () => {
    const notLinked = await app.inject({ method: 'POST', url: '/api/tg/auth', payload: { initData: initDataFor(999) } });
    assert.equal(notLinked.statusCode, 403);
    assert.equal(notLinked.json().error.code, 'forbidden');
    assert.match(notLinked.json().error.message, /Привязать Telegram/);

    const forged = initDataFor(777).replace(/hash=[0-9a-f]+/, `hash=${'0'.repeat(64)}`);
    const bad = await app.inject({ method: 'POST', url: '/api/tg/auth', payload: { initData: forged } });
    assert.equal(bad.statusCode, 401);
    assert.equal(bad.json().error.code, 'unauthorized');

    const old = await app.inject({ method: 'POST', url: '/api/tg/auth', payload: { initData: initDataFor(777, { auth_date: nowSec() - 4000 }) } });
    assert.equal(old.statusCode, 401);

    const empty = await app.inject({ method: 'POST', url: '/api/tg/auth', payload: {} });
    assert.equal(empty.statusCode, 400);
    assert.equal(ctx.sessions.length, 0);

    const ok = await app.inject({ method: 'POST', url: '/api/tg/auth', headers: { 'user-agent': 'TelegramWebView' }, payload: { initData: initDataFor(777) } });
    assert.equal(ok.statusCode, 200, ok.body);
    const body = ok.json();
    assert.equal(body.user.id, 'u1');
    assert.equal(body.user.telegramLinked, true);
    assert.equal(body.csrf, 'csrf-u1');
    assert.match(ok.headers['set-cookie'], /^sid=/);
    assert.equal(ctx.sessions.length, 1);
    assert.equal(ctx.sessions[0].userId, 'u1');
    assert.equal(ctx.sessions[0].meta.via, 'telegram');
    assert.equal(ctx.sessions[0].meta.ua, 'TelegramWebView');
  });

  test('/api/tg/auth: привязанный, но отключённый пользователь → 403', async () => {
    ctx.db.prepare("INSERT INTO telegram_links VALUES ('u3', 333, NULL, 333, '2026-12-01T00:00:00.000Z')").run();
    const res = await app.inject({ method: 'POST', url: '/api/tg/auth', payload: { initData: initDataFor(333) } });
    assert.equal(res.statusCode, 403);
    assert.equal(ctx.sessions.filter((s) => s.userId === 'u3').length, 0);
  });

  test('verifyInitDataForUser: initData должен принадлежать привязанному аккаунту', () => {
    assert.equal(tg.verifyInitDataForUser(ctx, 'u1', initDataFor(777)).ok, true);
    assert.equal(tg.verifyInitDataForUser(ctx, 'u1', initDataFor(888)).reason, 'user_mismatch');
    assert.equal(tg.verifyInitDataForUser(ctx, 'u2', initDataFor(777)).reason, 'user_mismatch');
    assert.equal(tg.verifyInitDataForUser(ctx, 'u1', initDataFor(777, { auth_date: nowSec() - 4000 })).reason, 'expired');
  });

  test('send-artifact: документ в чат с подписью и именем <name>.<kind>', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/tg/send-artifact', headers: { 'x-test-user': 'u1' }, payload: { artifactId: 'a1' } });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { ok: true });
    const call = stub.of('sendDocument')[0];
    assert.match(call.contentType, /^multipart\/form-data/);
    assert.equal(call.form.get('chat_id'), '777');
    assert.equal(call.form.get('caption'), 'Версия с замаскированными данными. Реальные значения видны только в студии на вашем устройстве.');
    const doc = call.form.get('document');
    assert.equal(doc.name, 'Требования BA.md');
    assert.equal(await doc.text(), '# Требования\nКарта [КАРТА-1] блокируется');
    assert.ok(ctx.audits.some((a) => a.action === 'telegram.send_artifact' && a.target === 'a1'));

    stub.reset();
    const yaml = await app.inject({ method: 'POST', url: '/api/tg/send-artifact', headers: { 'x-test-user': 'u1' }, payload: { artifactId: 'a2' } });
    assert.equal(yaml.statusCode, 200);
    assert.equal(stub.of('sendDocument')[0].form.get('document').name, 'openapi.yaml');
  });

  test('send-artifact: нет артефакта → 404, не привязан → 403, без входа → 401, бот заблокирован → 502', async () => {
    const missing = await app.inject({ method: 'POST', url: '/api/tg/send-artifact', headers: { 'x-test-user': 'u1' }, payload: { artifactId: 'nope' } });
    assert.equal(missing.statusCode, 404);
    const notLinked = await app.inject({ method: 'POST', url: '/api/tg/send-artifact', headers: { 'x-test-user': 'u2' }, payload: { artifactId: 'a1' } });
    assert.equal(notLinked.statusCode, 403);
    const anon = await app.inject({ method: 'POST', url: '/api/tg/send-artifact', payload: { artifactId: 'a1' } });
    assert.equal(anon.statusCode, 401);
    const noId = await app.inject({ method: 'POST', url: '/api/tg/send-artifact', headers: { 'x-test-user': 'u1' }, payload: {} });
    assert.equal(noId.statusCode, 400);
    assert.equal(stub.of('sendDocument').length, 0);

    stub.failures.set('sendDocument', { code: 403, description: 'Forbidden: bot was blocked by the user' });
    const blocked = await app.inject({ method: 'POST', url: '/api/tg/send-artifact', headers: { 'x-test-user': 'u1' }, payload: { artifactId: 'a1' } });
    assert.equal(blocked.statusCode, 502);
    assert.match(blocked.json().error.message, /разблокируйте/);
  });

  test('уведомления о прогонах: план готов, готово, ошибка — plain text и кнопка на прогон', async () => {
    const run = {
      id: 'r-42', title: 'Блокировка карты в приложении', status: 'awaiting_approval',
      plan: { summary: '', excluded: [], steps: [{ id: 's1' }, { id: 's2' }, { id: 's3' }] },
      estimate: { lowUsd: 1.1, highUsd: 1.6 }, costUsd: 0.6449, error: null, owner: { id: 'u1', name: 'Игорь Ш.' },
    };
    ctx.bus.emit('run:plan_ready', { run, userId: 'u1' });
    const plan = await waitFor(() => stub.of('sendMessage')[0]);
    assert.equal(plan.body.chat_id, 777);
    assert.equal(plan.body.text.split('\n')[0], 'План по задаче «Блокировка карты в приложении» готов: 3 шага, оценка $1,10–1,60');
    assert.equal(plan.body.parse_mode, undefined);
    assert.deepEqual(plan.body.reply_markup.inline_keyboard[0][0].web_app, { url: `${ORIGIN}/tg/#run=r-42` });

    stub.reset();
    ctx.bus.emit('run:done', { run: { ...run, status: 'done' }, userId: 'u1' });
    const done = await waitFor(() => stub.of('sendMessage')[0]);
    assert.equal(done.body.text, 'Готово: «Блокировка карты в приложении», стоимость $0,64');

    stub.reset();
    ctx.bus.emit('run:failed', { run: { ...run, title: 'Шаг‮\nс переносом', status: 'failed', error: 'Превышен бюджет' }, userId: 'u1' });
    const failed = await waitFor(() => stub.of('sendMessage')[0]);
    assert.equal(failed.body.text, 'Прогон «Шаг с переносом» остановлен: Превышен бюджет');

    stub.reset();
    ctx.bus.emit('run:done', { run, userId: 'u2' }); // не привязан — молчим
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(stub.of('sendMessage').length, 0);
  });

  test('DELETE /api/me/telegram удаляет привязку и пишет аудит', async () => {
    const res = await app.inject({ method: 'DELETE', url: '/api/me/telegram', headers: { 'x-test-user': 'u1' } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { ok: true });
    assert.equal(linkOf('u1'), undefined);
    assert.ok(ctx.audits.some((a) => a.userId === 'u1' && a.action === 'telegram.unlink'));
    const bye = await waitFor(() => stub.of('sendMessage')[0]);
    assert.equal(bye.body.chat_id, 777);

    const after = await app.inject({ method: 'POST', url: '/api/tg/auth', payload: { initData: initDataFor(777) } });
    assert.equal(after.statusCode, 403);
  });

  test('повторная привязка того же Telegram к другому пользователю снимает старую', async () => {
    const first = await newCode('u1');
    await webhook(startMsg(777, `/start link_${first.code}`));
    assert.equal(linkOf('u1').tg_user_id, 777);
    const second = await newCode('u2');
    await webhook(startMsg(777, `/start link_${second.code}`));
    assert.equal(linkOf('u1'), undefined);
    assert.equal(linkOf('u2').tg_user_id, 777);
    assert.ok(ctx.audits.some((a) => a.userId === 'u1' && a.action === 'telegram.unlink' && a.details.reason === 'relinked'));
  });
});

describe('маршруты без настроенного бота', () => {
  test('вебхук 404, вход и код привязки — 503', async () => {
    const tg = freshModule();
    const ctx = createCtx({ botToken: '' });
    const app = Fastify({ logger: false });
    await tg.register(app, ctx);
    await app.ready();
    try {
      const hook = await app.inject({ method: 'POST', url: `/tg/webhook/${SECRET}`, headers: { 'x-telegram-bot-api-secret-token': SECRET }, payload: {} });
      assert.equal(hook.statusCode, 404);
      const auth = await app.inject({ method: 'POST', url: '/api/tg/auth', payload: { initData: initDataFor(777) } });
      assert.equal(auth.statusCode, 503);
      const link = await app.inject({ method: 'POST', url: '/api/me/telegram/link', headers: { 'x-test-user': 'u1' }, payload: {} });
      assert.equal(link.statusCode, 503);
      assert.match(link.json().error.message, /не настроен/);
    } finally {
      await app.close();
    }
  });
});

describe('вспомогательное', () => {
  const { _internal: t } = freshModule();
  test('склонение, деньги, имя файла', () => {
    assert.deepEqual([1, 2, 5, 11, 21, 22, 25].map((n) => t.plural(n, 'шаг', 'шага', 'шагов')),
      ['шаг', 'шага', 'шагов', 'шагов', 'шаг', 'шага', 'шагов']);
    assert.equal(t.money(1.1), '1,10');
    const traversal = t.safeFileName('../../etc/passwd', 'md');
    assert.ok(!/[/\\]/.test(traversal) && !traversal.startsWith('.'), traversal);
    assert.equal(t.safeFileName('a"b<c>\n', 'md'), 'a_b_c_');
    assert.equal(t.safeFileName('', 'md'), 'artifact');
    assert.equal(t.safeFileName('report.md', 'md'), 'report');
  });
});
