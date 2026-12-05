'use strict';
// Критичные ветки безопасности и бюджета (ревью 🟠5–🟠12): step-up для новых факторов,
// утверждение из Telegram только кнопкой в чате, бюджет и лимиты, отзыв SSE, защита словарей.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const MOCK_PORT = 4124;
const BOT_TOKEN = '123456:TEST-token-for-security-tests';
process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${MOCK_PORT}`;
process.env.SETUP_TOKEN = 'setup-token-for-security-tests';
process.env.TELEGRAM_BOT_TOKEN = BOT_TOKEN;
process.env.TELEGRAM_WEBHOOK_SECRET = 'webhook-secret-for-tests';
process.env.ORIGIN = 'https://studio.example.test';
process.env.MOCK_DELAY_MS = '0';
process.env.MAX_ACTIVE_RUNS_PER_USER = '2';

// Bot API перехватываем: сеть не нужна, сообщения бота проверяем в тесте
const tgSent = [];
const realFetch = global.fetch;
global.fetch = async (url, opts) => {
  if (String(url).startsWith('https://api.telegram.org/')) {
    const method = String(url).split('/').pop();
    let body = null;
    try { body = typeof opts.body === 'string' ? JSON.parse(opts.body) : null; } catch { /* form-data */ }
    tgSent.push({ method, body });
    const result = method === 'getMe' ? { id: 1, username: 'test_bot' } : method === 'sendMessage' ? { message_id: tgSent.length } : true;
    return new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return realFetch(url, opts);
};

const { server: mock } = require('../scripts/mock-anthropic');
const { buildApp } = require('../server/index');

let app;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-sec-'));
const PASS = 'Correct-Horse-Battery-9';

function jar() {
  const cookies = {};
  let csrf = null;
  return {
    cookies,
    async req(method, url, body, extraHeaders = {}) {
      const headers = { ...extraHeaders };
      if (Object.keys(cookies).length) headers.cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
      if (csrf && method !== 'GET') headers['x-csrf-token'] = csrf;
      if (body !== undefined) headers['content-type'] = 'application/json';
      const res = await app.inject({ method, url, headers, payload: body !== undefined ? JSON.stringify(body) : undefined });
      for (const c of [].concat(res.headers['set-cookie'] || [])) {
        const [kv] = c.split(';');
        const [k, v] = kv.split('=');
        if (v) cookies[k] = v; else delete cookies[k];
      }
      let json = null;
      try { json = JSON.parse(res.body); } catch { /* not json */ }
      if (json && json.csrf) csrf = json.csrf;
      return { status: res.statusCode, json };
    },
  };
}
const db = () => app.studio.db;
const expireStepup = () => db().prepare('UPDATE sessions SET stepup_until = NULL').run();
async function waitFor(fn, ms = 15000) {
  const t = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 30));
  }
}
function initData(user, authDate = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams({ auth_date: String(authDate), query_id: 'q1', user: JSON.stringify(user) });
  const check = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  params.set('hash', crypto.createHmac('sha256', secret).update(check).digest('hex'));
  return params.toString();
}
function webhook(update) {
  return app.inject({
    method: 'POST', url: '/tg/webhook',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'webhook-secret-for-tests' },
    payload: JSON.stringify(update),
  });
}

const admin = jar();
const member = jar();
let memberId;

test.before(async () => {
  await new Promise((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));
  app = await buildApp({ logger: false, dataDir, legacyFile: null, telegramInit: false });
  await app.ready();
  let r = await admin.req('POST', '/api/setup', { token: 'setup-token-for-security-tests', email: 'admin@nbu.uz', name: 'Админ', password: PASS });
  assert.equal(r.status, 200);
  r = await admin.req('POST', '/api/admin/invites', { email: 'member@nbu.uz', role: 'member', monthlyBudgetUsd: 5 });
  const token = r.json.link.split('#invite=')[1];
  r = await member.req('POST', `/api/invites/${token}/accept`, { name: 'Участник', password: PASS });
  memberId = r.json.user.id;
});

test.after(async () => {
  await app.close();
  mock.close();
  global.fetch = realFetch;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('новый passkey и привязка Telegram требуют step-up (после окна свежего входа)', async () => {
  // сразу после входа — можно (свежая аутентификация)
  let r = await member.req('POST', '/api/auth/passkey/register/options', {});
  assert.equal(r.status, 200);
  expireStepup();
  r = await member.req('POST', '/api/auth/passkey/register/options', {});
  assert.equal(r.status, 403);
  assert.equal(r.json.error.code, 'stepup_required');
  assert.equal(r.json.error.method, 'password');
  r = await member.req('POST', '/api/me/telegram/link', {});
  assert.equal(r.status, 403);
  // пароль подтверждает действие и открывает окно на 5 минут
  r = await member.req('POST', '/api/me/telegram/link', { password: PASS });
  assert.equal(r.status, 200);
  assert.match(r.json.deepLink, /start=link_/);
});

test('словари без прототипа: agent=constructor и скилл constructor отклоняются', async () => {
  let r = await member.req('POST', '/api/runs', { task: 'Проверка словаря агентов', mode: 'single', agent: 'constructor' });
  assert.equal(r.status, 400);
  r = await admin.req('GET', '/api/admin/skills/constructor');
  assert.equal(r.status, 404);
  r = await admin.req('GET', '/api/admin/skills/__proto__');
  assert.equal(r.status, 404);
});

test('последнего администратора нельзя понизить', async () => {
  const me = await admin.req('GET', '/api/me');
  const r = await admin.req('PATCH', `/api/admin/users/${me.json.user.id}`, { role: 'member', password: PASS });
  assert.equal(r.status, 400);
});

let tgRunId;
test('Telegram: из веб-сессии утверждать «через Telegram» нельзя', async () => {
  const r0 = await member.req('POST', '/api/runs', { task: 'Задача для утверждения из Telegram', mode: 'auto', depth: 'quick' });
  assert.equal(r0.status, 200);
  tgRunId = r0.json.run.id;
  await waitFor(async () => (await member.req('GET', `/api/runs/${tgRunId}`)).json.run.status === 'awaiting_approval');
  const r = await member.req('POST', `/api/runs/${tgRunId}/approve`, { via: 'telegram', initData: 'x' });
  assert.equal(r.status, 403);
});

test('Telegram: Mini App просит подтверждение в чате, утверждает только нажатие владельца, кнопка одноразовая', async () => {
  // привязка Telegram к участнику
  db().prepare('INSERT INTO telegram_links(user_id, tg_user_id, tg_username, chat_id, linked_at) VALUES (?,?,?,?,?)')
    .run(memberId, 777001, 'member', 777001, new Date().toISOString());
  const tg = jar();
  const tgUser = { id: 777001, first_name: 'Участник' };
  let r = await tg.req('POST', '/api/tg/auth', { initData: initData(tgUser) });
  assert.equal(r.status, 200);
  tgSent.length = 0;
  r = await tg.req('POST', `/api/runs/${tgRunId}/approve`, { via: 'telegram', initData: initData(tgUser) });
  assert.equal(r.status, 202, JSON.stringify(r.json));
  assert.equal(r.json.pending, 'telegram_confirm');
  // прогон ещё не утверждён
  assert.equal(db().prepare('SELECT status FROM runs WHERE id = ?').get(tgRunId).status, 'awaiting_approval');
  const msg = tgSent.find((m) => m.method === 'sendMessage' && m.body && m.body.reply_markup && m.body.reply_markup.inline_keyboard);
  assert.ok(msg, 'бот прислал кнопку подтверждения');
  const data = msg.body.reply_markup.inline_keyboard[0][0].callback_data;
  assert.match(data, /^ap:/);

  // чужой аккаунт Telegram нажать не может
  await webhook({ update_id: 1, callback_query: { id: 'cb1', data, from: { id: 999999 }, message: { message_id: 5, chat: { id: 999999, type: 'private' }, text: 'x' } } });
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(db().prepare('SELECT status FROM runs WHERE id = ?').get(tgRunId).status, 'awaiting_approval');

  // владелец нажимает — план утверждён
  await webhook({ update_id: 2, callback_query: { id: 'cb2', data, from: { id: 777001 }, message: { message_id: 5, chat: { id: 777001, type: 'private' }, text: 'x' } } });
  await waitFor(() => db().prepare('SELECT status FROM runs WHERE id = ?').get(tgRunId).status !== 'awaiting_approval');
  const run = db().prepare('SELECT status, approved_via FROM runs WHERE id = ?').get(tgRunId);
  assert.equal(run.approved_via, 'telegram');

  // повторное нажатие той же кнопки ничего не делает
  tgSent.length = 0;
  await webhook({ update_id: 3, callback_query: { id: 'cb3', data, from: { id: 777001 }, message: { message_id: 5, chat: { id: 777001, type: 'private' }, text: 'x' } } });
  await waitFor(() => tgSent.some((m) => m.method === 'answerCallbackQuery'));
  const ans = tgSent.find((m) => m.method === 'answerCallbackQuery');
  assert.match(ans.body.text, /использована|устарела/);
});

test('N5: кнопка «Утвердить» не срабатывает после понижения до наблюдателя', async () => {
  const r0 = await member.req('POST', '/api/runs', { task: 'Задача для проверки прав кнопки Telegram', mode: 'auto', depth: 'quick' });
  assert.equal(r0.status, 200);
  const id = r0.json.run.id;
  await waitFor(async () => (await member.req('GET', `/api/runs/${id}`)).json.run.status === 'awaiting_approval');
  await waitFor(() => tgSent.some((m) => m.method === 'sendMessage' && m.body && m.body.reply_markup && m.body.reply_markup.inline_keyboard
    && String(m.body.text).includes('Задача для проверки прав')));
  const msg = [...tgSent].reverse().find((m) => m.method === 'sendMessage' && m.body && m.body.reply_markup && m.body.reply_markup.inline_keyboard);
  const data = msg.body.reply_markup.inline_keyboard[0][0].callback_data;
  // понижаем роль (кнопки пользователя отзываются) — затем нажатие ничего не утверждает
  db().prepare("UPDATE users SET role = 'viewer' WHERE id = ?").run(memberId);
  await webhook({ update_id: 10, callback_query: { id: 'cb10', data, from: { id: 777001 }, message: { message_id: 9, chat: { id: 777001, type: 'private' }, text: 'x' } } });
  await new Promise((res) => setTimeout(res, 80));
  assert.equal(db().prepare('SELECT status FROM runs WHERE id = ?').get(id).status, 'awaiting_approval');
  db().prepare("UPDATE users SET role = 'member' WHERE id = ?").run(memberId);
  db().prepare("UPDATE runs SET status = 'rejected' WHERE id = ?").run(id);
});

test('бюджет: replan и создание при исчерпанном бюджете → 402; лимит активных прогонов → 429', async () => {
  await waitFor(() => ['done', 'failed'].includes(db().prepare('SELECT status FROM runs WHERE id = ?').get(tgRunId).status), 30000);
  // создаём прогон, пока бюджет есть
  let r = await member.req('POST', '/api/runs', { task: 'Прогон для проверки replan', mode: 'auto', depth: 'quick' });
  const id = r.json.run.id;
  await waitFor(async () => (await member.req('GET', `/api/runs/${id}`)).json.run.status === 'awaiting_approval');
  // бюджет исчерпан
  db().prepare('UPDATE users SET monthly_budget_micro = 0 WHERE id = ?').run(memberId);
  r = await member.req('POST', `/api/runs/${id}/replan`, { feedback: 'Добавь шаг QA' });
  assert.equal(r.status, 402);
  r = await member.req('POST', '/api/runs', { task: 'Ещё одна задача без бюджета', mode: 'auto' });
  assert.equal(r.status, 402);
  // лимит активных прогонов (в тесте — 2 на пользователя)
  db().prepare('UPDATE users SET monthly_budget_micro = 100000000 WHERE id = ?').run(memberId);
  db().prepare("UPDATE runs SET status = 'running' WHERE id = ?").run(id);
  const other = db().prepare('SELECT id FROM runs WHERE user_id = ? AND id != ? LIMIT 1').get(memberId, id);
  db().prepare("UPDATE runs SET status = 'running' WHERE id = ?").run(other.id);
  r = await member.req('POST', '/api/runs', { task: 'Третий одновременный прогон', mode: 'auto' });
  assert.equal(r.status, 429);
  db().prepare("UPDATE runs SET status = 'stopped' WHERE id IN (?, ?)").run(id, other.id);
});

test('резерв бюджета: оценка идущего прогона уменьшает остаток для следующего утверждения', async () => {
  const { orch } = app.studio;
  db().prepare('UPDATE users SET monthly_budget_micro = 10000000 WHERE id = ?').run(memberId); // $10
  const spent = db().prepare('SELECT COALESCE(SUM(cost_micro),0) s FROM usage WHERE user_id = ?').get(memberId).s;
  const before = orch.budgetLeft(memberId);
  db().prepare("INSERT INTO runs(id, user_id, title, task, mode, depth, visibility, status, created_at, updated_at, estimate_high_micro, cost_micro) VALUES ('res1', ?, 't', 't', 'auto', 'quick', 'private', 'running', ?, ?, 3000000, 1000000)")
    .run(memberId, new Date().toISOString(), new Date().toISOString());
  const after = orch.budgetLeft(memberId);
  assert.equal(Math.round((before - after) * 1e6), 2000000, `резерв $2 (оценка $3 − потрачено $1), потрачено ранее ${spent}`);
  db().prepare("DELETE FROM runs WHERE id = 'res1'").run();
});

test('SSE: поток закрывается, когда пользователя отключили', async () => {
  const { orch } = app.studio;
  void orch;
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const r = db().prepare('SELECT id FROM runs WHERE user_id = ? ORDER BY created_at LIMIT 1').get(memberId);
  const cookie = Object.entries(member.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  const ended = new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: `/api/runs/${r.id}/events`, headers: { cookie } }, (res) => {
      assert.equal(res.statusCode, 200);
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve(buf));
    });
    req.on('error', reject);
    setTimeout(() => reject(new Error('поток не закрылся')), 5000);
  });
  await new Promise((res) => setTimeout(res, 150));
  const users = await admin.req('GET', '/api/admin/users');
  const m = users.json.users.find((u) => u.email === 'member@nbu.uz');
  const p = await admin.req('PATCH', `/api/admin/users/${m.id}`, { status: 'disabled', password: PASS });
  assert.equal(p.status, 200);
  const body = await ended;
  assert.match(body, /event: revoked/);
});

// ── Повторное ревью: N1, N2, N4, N5, N7 ───────────────────────────────────────

test('N1: у пользователя с passkey вход паролем не открывает окно step-up', async () => {
  const a2 = jar();
  let r = await admin.req('POST', '/api/admin/invites', { email: 'keyholder@nbu.uz', role: 'admin', password: PASS });
  assert.equal(r.status, 200);
  const token = r.json.link.split('#invite=')[1];
  r = await a2.req('POST', '/api/invites/accept', { token, name: 'С ключом', password: PASS });
  assert.equal(r.status, 200);
  db().prepare('INSERT INTO credentials(id, user_id, public_key, counter, name, created_at) VALUES (?,?,?,?,?,?)')
    .run('cred-n1', r.json.user.id, Buffer.from([1, 2, 3]), 0, 'тест', new Date().toISOString());
  const fresh = jar();
  r = await fresh.req('POST', '/api/auth/login', { email: 'keyholder@nbu.uz', password: PASS });
  assert.equal(r.status, 200);
  r = await fresh.req('POST', '/api/admin/invites', { email: 'n1-victim@nbu.uz', role: 'admin' });
  assert.equal(r.status, 403);
  assert.equal(r.json.error.method, 'passkey');
  r = await fresh.req('POST', '/api/auth/passkey/register/options', {});
  assert.equal(r.status, 403);
  // пароль не заменяет passkey и в теле запроса
  r = await fresh.req('POST', '/api/admin/invites', { email: 'n1-victim@nbu.uz', role: 'admin', password: PASS });
  assert.equal(r.status, 403);
});

test('N2: лимиты не обходятся %-кодированием пути', async () => {
  const codes = [];
  for (let i = 0; i < 13; i++) {
    const r = await app.inject({ method: 'POST', url: '/%61pi/auth/login', payload: { email: 'pct@nbu.uz', password: 'wrong-password-123' }, remoteAddress: '10.9.9.9' });
    codes.push(r.statusCode);
  }
  assert.ok(codes.some((c) => c === 429 || c === 423), codes.join(','));
});

test('N4: блокировка входа по e-mail не мешает step-up в уже открытой сессии; заблокированная пара не накручивает e-mail', async () => {
  // пара e-mail+IP заблокирована → дальнейшие попытки с этого адреса не увеличивают счётчик e-mail
  for (let i = 0; i < 40; i++) {
    await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'admin@nbu.uz', password: 'wrong-password-123' }, remoteAddress: '10.8.8.8' });
  }
  const key = 'e:' + crypto.createHash('sha256').update('admin@nbu.uz').digest('hex');
  const row = db().prepare('SELECT fails FROM login_attempts WHERE key = ?').get(key);
  assert.ok(row && row.fails <= 11, `счётчик e-mail: ${row && row.fails}`);
  // e-mail заблокирован целиком (50 неудач с разных адресов)
  for (let i = 0; i < 50; i++) {
    await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'admin@nbu.uz', password: 'wrong-password-123' }, remoteAddress: `10.7.${i}.1` });
  }
  // администратор в открытой сессии подтверждает действие паролем — блокировка по e-mail не мешает
  expireStepup();
  const r = await admin.req('PUT', '/api/admin/settings', { globalMonthlyBudgetUsd: null, defaultUserBudgetUsd: 50, password: PASS });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  db().prepare('DELETE FROM login_attempts').run();
});

test('N7: прототип верхнего уровня открывается только в обёртке-песочнице', async () => {
  const art = db().prepare("SELECT a.id FROM artifacts a JOIN runs r ON r.id = a.run_id WHERE a.kind = 'html' AND r.user_id = ? LIMIT 1").get(memberId);
  assert.ok(art, 'в прогонах участника должен быть HTML-прототип');
  const cookie = Object.entries(admin.cookies).map(([k, v]) => `${k}=${v}`).join('; '); // участник к этому моменту отключён
  let r = await app.inject({ method: 'GET', url: `/proto/${art.id}`, headers: { cookie, 'sec-fetch-dest': 'document' } });
  assert.equal(r.statusCode, 302);
  assert.equal(r.headers.location, `/proto/${art.id}/view`);
  r = await app.inject({ method: 'GET', url: `/proto/${art.id}/view`, headers: { cookie } });
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /<iframe src="\/proto\/[^"]+" sandbox="allow-scripts allow-forms"/);
  r = await app.inject({ method: 'GET', url: `/proto/${art.id}`, headers: { cookie, 'sec-fetch-dest': 'iframe' } });
  assert.equal(r.statusCode, 200);
  assert.match(r.headers['content-security-policy'], /sandbox allow-scripts allow-forms/);
});

test('N9: пользователь с passkey не меняет пароль и не отзывает устройства без подтверждения passkey', async () => {
  const fresh = jar();
  let r = await fresh.req('POST', '/api/auth/login', { email: 'keyholder@nbu.uz', password: PASS });
  assert.equal(r.status, 200);
  r = await fresh.req('POST', '/api/me/password', { current: PASS, next: 'Another-Strong-Pass-77', revokeFactors: true });
  assert.equal(r.status, 403);
  assert.equal(r.json.error.method, 'passkey');
  assert.equal(db().prepare("SELECT COUNT(*) n FROM credentials WHERE id = 'cred-n1'").get().n, 1);
});

test('N7: без Sec-Fetch-Dest прототип отдаётся только с меткой фрейма ?embed=1', async () => {
  const art = db().prepare("SELECT a.id FROM artifacts a JOIN runs r ON r.id = a.run_id WHERE a.kind = 'html' AND r.user_id = ? LIMIT 1").get(memberId);
  const cookie = Object.entries(admin.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  let r = await app.inject({ method: 'GET', url: `/proto/${art.id}`, headers: { cookie } });
  assert.equal(r.statusCode, 302);
  r = await app.inject({ method: 'GET', url: `/proto/${art.id}?embed=1`, headers: { cookie } });
  assert.equal(r.statusCode, 200);
});
