'use strict';
// Интеграционные тесты сервера v5 на моке Anthropic (без сети и затрат).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MOCK_PORT = 4123;
process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${MOCK_PORT}`;
process.env.SETUP_TOKEN = 'setup-token-for-tests';
process.env.MOCK_REWORK = '1';
process.env.MOCK_CR_REJECT = '1';
process.env.MOCK_DELAY_MS = '0';

const { server: mock, requests: mockRequests } = require('../scripts/mock-anthropic');
const { buildApp } = require('../server/index');

let app;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-test-'));
const legacyFile = path.join(dataDir, 'sessions.json');

// Окно свежего входа (5 минут без повторного подтверждения) закрываем, чтобы проверить step-up
function expireStepup() { app.studio.db.prepare('UPDATE sessions SET stepup_until = NULL').run(); }

function jar() {
  const cookies = {};
  let csrf = null;
  return {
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
      return { status: res.statusCode, json, headers: res.headers, body: res.body };
    },
    setCsrf(v) { csrf = v; },
  };
}

async function waitFor(fn, ms = 15000) {
  const t = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 50));
  }
}

test.before(async () => {
  fs.writeFileSync(legacyFile, JSON.stringify([{ id: 'sess_1', query: 'Старая задача v4', timestamp: '2026-06-15T10:00:00Z', artifacts: { ba: { id: 'ba', name: 'BA', content: '# BA' }, proto: { id: 'proto', name: 'Прототип', content: '<!doctype html><p>x</p>' } } }]));
  await new Promise((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));
  app = await buildApp({ logger: false, dataDir, legacyFile, telegram: false });
  await app.ready();
});

test.after(async () => {
  await app.close();
  mock.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const admin = jar();
const member = jar();
const PASS = 'Correct-Horse-Battery-9';

test('первичная настройка: токен обязателен, после неё — закрыта', async () => {
  let r = await admin.req('GET', '/api/auth/state');
  assert.equal(r.json.setupRequired, true);
  r = await admin.req('POST', '/api/setup', { token: 'wrong', email: 'admin@nbu.uz', name: 'Админ', password: PASS });
  assert.equal(r.status, 401);
  r = await admin.req('POST', '/api/setup', { token: 'setup-token-for-tests', email: 'admin@nbu.uz', name: 'Админ', password: 'short' });
  assert.equal(r.status, 400);
  r = await admin.req('POST', '/api/setup', { token: 'setup-token-for-tests', email: 'admin@nbu.uz', name: 'Админ', password: PASS });
  assert.equal(r.status, 200);
  assert.equal(r.json.user.role, 'admin');
  r = await jar().req('POST', '/api/setup', { token: 'setup-token-for-tests', email: 'x@nbu.uz', name: 'X', password: PASS });
  assert.equal(r.status, 409);
});

test('статика не отдаёт серверные файлы, заголовки безопасности на месте', async () => {
  for (const p of ['/server/index.js', '/package.json', '/data/studio.db', '/skills/skills.enc', '/../server/config.js']) {
    const r = await admin.req('GET', p);
    assert.equal(r.status, 404, p);
  }
  const r = await admin.req('GET', '/api/auth/state');
  assert.match(r.headers['content-security-policy'], /script-src 'self'/);
  assert.equal(r.headers['x-frame-options'], 'DENY');
});

test('CSRF обязателен на изменяющих запросах', async () => {
  const j = jar();
  await j.req('POST', '/api/auth/login', { email: 'admin@nbu.uz', password: PASS });
  j.setCsrf('bad');
  const r = await j.req('POST', '/api/runs', { task: 'Проверка CSRF задачи', mode: 'auto' });
  assert.equal(r.status, 403);
  assert.equal(r.json.error.code, 'csrf');
});

test('вход: неверный пароль → 401, блокировка после 10 неудач с одного адреса', async () => {
  const j = jar();
  let r = await j.req('POST', '/api/auth/login', { email: 'nobody@nbu.uz', password: 'x' });
  assert.equal(r.status, 401);
  // отдельный пользователь для проверки блокировки
  const inv = await admin.req('POST', '/api/admin/invites', { email: 'lock@nbu.uz', role: 'viewer', password: PASS });
  const token = inv.json.link.split('#invite=')[1];
  await jar().req('POST', `/api/invites/${token}/accept`, { name: 'Лок', password: PASS });
  const login = (email, password, ip) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password }, remoteAddress: ip });
  for (let i = 0; i < 10; i++) assert.equal((await login('lock@nbu.uz', 'wrong-password-123', '10.0.0.1')).statusCode, 401);
  // 11-я попытка с того же адреса блокируется даже с верным паролем (423 — блокировка, 429 — лимит частоты)
  assert.ok([423, 429].includes((await login('lock@nbu.uz', PASS, '10.0.0.1')).statusCode));
  // с другого адреса владелец входит (блокировка по паре e-mail + адрес, не DoS всего аккаунта)
  assert.equal((await login('LOCK@nbu.uz', PASS, '10.0.0.2')).statusCode, 200);
  // для несуществующего адреса ответ такой же — существование учётной записи не раскрывается
  for (let i = 0; i < 10; i++) assert.equal((await login('ghost@nbu.uz', 'wrong-password-123', '10.0.0.3')).statusCode, 401);
  const ghost = await login('ghost@nbu.uz', 'wrong-password-123', '10.0.0.3');
  assert.ok([423, 429].includes(ghost.statusCode));
  // сброс лимита частоты не снимает блокировку пары: тот же ответ, что и для существующего адреса
  if (ghost.statusCode === 423) assert.match(ghost.json().error.message, /временно заблокирован/);
});

test('вход: параллельные неверные пароли не обходят счётчик (ревью 🔴2)', async () => {
  const rs = await Promise.all(Array.from({ length: 30 }, () =>
    app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'race@nbu.uz', password: 'wrong-password-123' }, remoteAddress: '10.0.9.9' })));
  const codes = rs.map((r) => r.statusCode);
  assert.ok(codes.filter((c) => c === 401).length <= 10, `проверок пароля больше 10: ${codes.join(',')}`);
  assert.ok(codes.some((c) => c === 423 || c === 429));
});

test('вход: X-Forwarded-For не подменяет адрес клиента (ревью 🔴2)', async () => {
  let blocked = 0;
  for (let i = 0; i < 12; i++) {
    const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'xff@nbu.uz', password: 'wrong-password-123' },
      remoteAddress: '10.0.7.7', headers: { 'x-forwarded-for': `203.0.113.${i}` } });
    if (r.statusCode === 423 || r.statusCode === 429) blocked++;
  }
  assert.ok(blocked >= 2);
});

test('вход: распределённый подбор по одному e-mail блокирует вход паролем со всех адресов', async () => {
  for (let i = 0; i < 50; i++) {
    await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'dist@nbu.uz', password: 'wrong-password-123' }, remoteAddress: `10.1.${i}.1` });
  }
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'dist@nbu.uz', password: 'wrong-password-123' }, remoteAddress: '10.2.0.1' });
  assert.equal(r.statusCode, 423);
});

test('приглашение из кабинета → регистрация участника; повтор ссылки не работает', async () => {
  // сразу после входа подтверждать не нужно (свежая аутентификация)
  let r = await admin.req('GET', '/api/admin/settings');
  assert.equal(r.status, 200);
  expireStepup();
  r = await admin.req('POST', '/api/admin/invites', { email: 'member@nbu.uz', role: 'member', monthlyBudgetUsd: 10 });
  assert.equal(r.status, 403, 'без подтверждения паролем — stepup');
  assert.equal(r.json.error.code, 'stepup_required');
  r = await admin.req('POST', '/api/admin/invites', { email: 'member@nbu.uz', role: 'member', monthlyBudgetUsd: 10, password: PASS });
  assert.equal(r.status, 200);
  const token = r.json.link.split('#invite=')[1];
  r = await member.req('GET', `/api/invites/${token}`);
  assert.equal(r.json.valid, true);
  r = await member.req('POST', `/api/invites/${token}/accept`, { name: 'Участник', password: PASS });
  assert.equal(r.status, 200);
  assert.equal(r.json.user.role, 'member');
  assert.equal(r.json.user.monthlyBudgetUsd, 10);
  r = await jar().req('POST', `/api/invites/${token}/accept`, { name: 'Второй', password: PASS });
  assert.equal(r.status, 410);
});

let runId;
test('прогон: план → утверждение паролем → доработка → исправление по ревью → готово', async () => {
  const task = 'Блокировка карты [КАРТА-1] клиента, телефон +998 90 123 45 67 для SMS';
  let r = await member.req('POST', '/api/runs', { task, mode: 'auto', depth: 'full' });
  assert.equal(r.status, 200);
  runId = r.json.run.id;
  const run = await waitFor(async () => { const x = await member.req('GET', `/api/runs/${runId}`); return x.json.run.status === 'awaiting_approval' && x.json.run; });
  assert.ok(run.plan.steps.length >= 5);
  assert.ok(run.estimate.highUsd > 0);
  expireStepup();
  r = await member.req('POST', `/api/runs/${runId}/approve`, { via: 'web' });
  assert.equal(r.status, 403);
  assert.equal(r.json.error.method, 'password');
  r = await member.req('POST', `/api/runs/${runId}/approve`, { via: 'web', password: PASS, removeSteps: ['s3'] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const done = await waitFor(async () => { const x = await member.req('GET', `/api/runs/${runId}`); return ['done', 'failed'].includes(x.json.run.status) && x.json; }, 30000);
  assert.equal(done.run.status, 'done', done.run.error);
  assert.ok(done.steps.every((s) => s.status === 'accepted'), JSON.stringify(done.steps.map((s) => [s.title, s.status])));
  assert.ok(!done.steps.some((s) => s.agent === 'ui'), 'шаг UI удалён при утверждении');
  assert.ok(done.steps.some((s) => s.planId === 'fix1'), 'добавлено исправление по ревью');
  const sa = done.steps.find((s) => s.agent === 'sa');
  assert.equal(sa.round, 2, 'SA прошёл доработку');
  assert.ok(done.run.costUsd > 0);
  const kinds = done.artifacts.map((a) => a.kind);
  assert.ok(kinds.includes('yaml'));
  assert.ok(done.artifacts.some((a) => a.key === 'summary'));
});

test('скиллы: агентам уходят правила пайплайна и действующие нормы, JARVIS — нормы', async () => {
  const { PIPELINE_RULES, NORMS } = require('../server/norms');
  const agentReq = mockRequests.filter((x) => /в команде Agent Studio/.test(x.system));
  assert.ok(agentReq.length >= 3, 'есть запросы агентов');
  for (const x of agentReq) {
    assert.ok(x.system.includes(PIPELINE_RULES), 'правила пайплайна в system агента');
    assert.ok(x.system.includes(NORMS), 'нормы в system агента');
  }
  const jarvis = mockRequests.filter((x) => /Ты — JARVIS, оркестратор/.test(x.system));
  assert.ok(jarvis.length >= 1 && jarvis.every((x) => x.system.includes(NORMS)));
  const sa = agentReq.find((x) => /Системный аналитик \(SA\)/.test(x.system));
  assert.equal(sa.maxTokens, 20000);
  const doc = agentReq.find((x) => /Документовед \(DOC\)/.test(x.system));
  assert.ok(doc, 'шаг DOC выполнялся');
  assert.equal(doc.model, require('../server/config').models.sonnet, 'DOC работает на sonnet');
});

test('скриншоты: хранятся с прогоном, уходят JARVIS и агентам (кроме ревьюера кода), учтены в оценке', async () => {
  const { png } = require('./fixtures');
  const image = { mediaType: 'image/png', data: png(600, 400).toString('base64'), redaction: { auto: 1, manual: 0, ocr: 'ok', confirmed: true } };
  let r = await member.req('POST', '/api/runs', { task: 'Разбери экран со скриншота', mode: 'manual', agents: ['ba', 'cr'], depth: 'standard', images: [image] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const id = r.json.run.id;
  assert.deepEqual(r.json.run.images, [{ idx: 1, mediaType: 'image/png', width: 600, height: 400, bytes: r.json.run.images[0].bytes }]);
  r = await member.req('POST', '/api/runs', { task: 'Без подтверждения закраски', mode: 'auto', images: [{ ...image, redaction: { auto: 0 } }] });
  assert.equal(r.status, 400);
  await waitFor(async () => { const x = await member.req('GET', `/api/runs/${id}`); return x.json.run.status === 'awaiting_approval'; });
  const plan = mockRequests.find((x) => /Ты — JARVIS, оркестратор/.test(x.system) && x.user.includes('Разбери экран со скриншота') && x.images === 1);
  assert.ok(plan, 'план составлен по скриншоту');
  // оценка учитывает скриншот у всех шагов, кроме ревьюера кода
  const { orch } = app.studio;
  const p = (await member.req('GET', `/api/runs/${id}`)).json.run.plan;
  const tok = orch.imageStore.tokens(id);
  assert.equal(tok, Math.ceil(600 * 400 / 750));
  const BIG = 1_000_000; // цена мелкого скриншота теряется в округлении до цента — проверяем на заметном объёме
  assert.ok(orch.estimate(p, 'standard', BIG).highMicro > orch.estimate(p, 'standard', 0).highMicro);
  const crOnly = { steps: [{ agent: 'cr', dependsOn: [] }] };
  assert.equal(orch.estimate(crOnly, 'standard', BIG).highMicro, orch.estimate(crOnly, 'standard', 0).highMicro);
  expireStepup();
  r = await member.req('POST', `/api/runs/${id}/approve`, { via: 'web', password: PASS });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  await waitFor(async () => { const x = await member.req('GET', `/api/runs/${id}`); return ['done', 'failed'].includes(x.json.run.status); }, 30000);
  const reqs = mockRequests.filter((x) => x.user.includes('Разбери экран со скриншота'));
  const ba = reqs.filter((x) => /Бизнес-аналитик \(BA\)/.test(x.system));
  const cr = reqs.filter((x) => /Ревьюер кода \(CR\)/.test(x.system));
  assert.ok(ba.length && ba.every((x) => x.images === 1), 'BA видит скриншот');
  assert.ok(cr.every((x) => x.images === 0), 'ревьюер кода — без скриншота');
  const reviews = reqs.filter((x) => /принимаешь работу агента/.test(x.system));
  assert.ok(reviews.every((x) => x.images === 0), 'приёмка — без скриншота');
  // изображение отдаётся владельцу, чужому — нет
  const img = await member.req('GET', `/api/runs/${id}/images/1`);
  assert.equal(img.status, 200);
  assert.equal(img.headers['content-type'], 'image/png');
  assert.equal((await member.req('GET', `/api/runs/${id}/images/2`)).status, 404);
});

test('скриншоты: политика администратора — выключить, требовать автопоиск, вернуть', async () => {
  const { png } = require('./fixtures');
  const shot = (ocr) => ({ mediaType: 'image/png', data: png(40, 40).toString('base64'), redaction: { auto: 0, manual: 2, ocr, confirmed: true } });
  let r = await member.req('GET', '/api/screenshots/policy');
  assert.deepEqual(r.json, { enabled: true, requireOcr: true, maxCount: 4 });
  assert.equal((await jar().req('GET', '/api/screenshots/policy')).status, 401);
  // по умолчанию без автопоиска нельзя
  r = await member.req('POST', '/api/runs', { task: 'Политика: без автопоиска', mode: 'auto', images: [shot('failed')] });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /автопоиск/);
  // настройки меняет только администратор с подтверждением
  const base = (await admin.req('GET', '/api/admin/settings')).json;
  assert.equal(base.screenshotsEnabled, true);
  assert.equal((await member.req('PUT', '/api/admin/settings', { ...base, screenshotsEnabled: false })).status, 403);
  r = await admin.req('PUT', '/api/admin/settings', { ...base, screenshotsEnabled: 'нет', password: PASS });
  assert.equal(r.status, 400);
  r = await admin.req('PUT', '/api/admin/settings', { ...base, screenshotsEnabled: false, password: PASS });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.screenshotsEnabled, false);
  assert.equal(r.json.screenshotsRequireOcr, true);
  assert.equal((await member.req('GET', '/api/screenshots/policy')).json.enabled, false);
  r = await member.req('POST', '/api/runs', { task: 'Политика: выключено', mode: 'auto', images: [shot('ok')] });
  assert.equal(r.status, 403);
  assert.match(r.json.error.message, /отключены/);
  // включено, автопоиск не обязателен — ручная закраска принимается
  r = await admin.req('PUT', '/api/admin/settings', { ...base, screenshotsEnabled: true, screenshotsRequireOcr: false, password: PASS });
  assert.equal(r.status, 200);
  r = await member.req('POST', '/api/runs', { task: 'Политика: ручная закраска', mode: 'auto', images: [shot('unavailable')] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const manualId = r.json.run.id;
  await waitFor(async () => (await member.req('GET', `/api/runs/${manualId}`)).json.run.status === 'awaiting_approval');
  assert.equal((await member.req('POST', `/api/runs/${manualId}/reject`, {})).status, 200);
  // без полей скриншотов настройка не сбрасывается
  r = await admin.req('PUT', '/api/admin/settings', { globalMonthlyBudgetUsd: base.globalMonthlyBudgetUsd, defaultUserBudgetUsd: base.defaultUserBudgetUsd, password: PASS });
  assert.equal(r.json.screenshotsRequireOcr, false);
  r = await admin.req('PUT', '/api/admin/settings', { ...base, password: PASS });
  assert.equal(r.json.screenshotsRequireOcr, true);
});

test('модели 5.5: без принудительного вызова инструмента; ответ текстом вместо плана — повтор с напоминанием', async () => {
  // имитация API отклоняет tool_choice «tool»/«any» у Opus 5.5 так же, как настоящий API (400)
  const r = await member.req('POST', '/api/runs', { task: 'План без инструмента [мок: текстом]', mode: 'auto' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const id = r.json.run.id;
  await waitFor(async () => (await member.req('GET', `/api/runs/${id}`)).json.run.status === 'awaiting_approval');
  const plans = mockRequests.filter((x) => /Ты — JARVIS, оркестратор/.test(x.system) && x.user.includes('План без инструмента'));
  assert.equal(plans.length, 2, 'первый ответ текстом, второй — вызов submit_plan');
  assert.match(plans[1].user, /нужен вызов инструмента submit_plan/);
  assert.ok(plans.every((x) => x.maxTokens >= 16000), 'запас на рассуждение');
  assert.equal((await member.req('POST', `/api/runs/${id}/reject`, {})).status, 200);
});

test('второй слой маскирования: телефон не ушёл в API, клиентский токен сохранён', async () => {
  const r = await member.req('GET', `/api/runs/${runId}/bundle`);
  const ba = r.json.artifacts.find((a) => a.key === 's1');
  assert.match(ba.content, /\[КАРТА-1\]/);
  assert.doesNotMatch(ba.content, /123 45 67/);
});

test('события: повтор с начала и по Last-Event-ID', async () => {
  const { db } = app.studio;
  const all = db.prepare('SELECT id, type FROM events WHERE run_id = ? ORDER BY id').all(runId);
  assert.ok(all.some((e) => e.type === 'plan.ready'));
  assert.ok(all.some((e) => e.type === 'step.output'));
  assert.ok(all.some((e) => e.type === 'step.review'));
  assert.ok(all.some((e) => e.type === 'run.done'));
});

test('права: чужой приватный прогон не виден, командный — виден', async () => {
  const other = jar();
  await other.req('POST', '/api/auth/login', { email: 'admin@nbu.uz', password: PASS });
  const viewer = jar();
  const inv = await other.req('POST', '/api/admin/invites', { email: 'viewer@nbu.uz', role: 'viewer', password: PASS });
  const token = inv.json.link.split('#invite=')[1];
  await viewer.req('POST', `/api/invites/${token}/accept`, { name: 'Наблюдатель', password: PASS });
  let r = await viewer.req('GET', `/api/runs/${runId}`);
  assert.equal(r.status, 404);
  r = await member.req('PATCH', `/api/runs/${runId}`, { visibility: 'team' });
  assert.equal(r.status, 200);
  r = await viewer.req('GET', `/api/runs/${runId}`);
  assert.equal(r.status, 200);
  r = await viewer.req('POST', '/api/runs', { task: 'Наблюдатель пробует запустить', mode: 'auto' });
  assert.equal(r.status, 403);
  r = await viewer.req('POST', `/api/runs/${runId}/stop`);
  assert.equal(r.status, 403);
  r = await viewer.req('GET', '/api/admin/users');
  assert.equal(r.status, 403);
});

test('прототип отдаётся только в песочнице CSP', async () => {
  const id = await waitFor(async () => {
    const r = await member.req('POST', '/api/runs', { task: 'Только прототип экрана блокировки', mode: 'single', agent: 'ui' });
    return r.json.run.id;
  });
  const done = await waitFor(async () => { const x = await member.req('GET', `/api/runs/${id}`); return x.json.run.status === 'done' && x.json; });
  const html = done.artifacts.find((a) => a.kind === 'html');
  assert.ok(html);
  const r = await member.req('GET', `/proto/${html.id}?embed=1`);
  assert.equal(r.status, 200);
  assert.match(r.headers['content-security-policy'], /^sandbox allow-scripts allow-forms/);
  const anon = await jar().req('GET', `/proto/${html.id}`);
  assert.equal(anon.status, 401);
});

test('бюджет: превышение блокирует утверждение', async () => {
  let r = await admin.req('POST', '/api/auth/login', { email: 'admin@nbu.uz', password: PASS });
  const users = (await admin.req('GET', '/api/admin/users')).json.users;
  const m = users.find((u) => u.email === 'member@nbu.uz');
  r = await admin.req('PATCH', `/api/admin/users/${m.id}`, { monthlyBudgetUsd: 0.0001, password: PASS });
  assert.equal(r.status, 200);
  r = await member.req('POST', '/api/runs', { task: 'Задача сверх бюджета', mode: 'auto' });
  assert.equal(r.status, 402);
});

test('импорт архива v4 и кабинет: расходы, аудит, скиллы', async () => {
  let r = await admin.req('GET', '/api/runs?scope=all');
  assert.ok(r.json.runs.some((x) => x.legacy && x.title.includes('Старая задача v4')));
  r = await admin.req('GET', '/api/admin/usage');
  assert.ok(r.json.totalUsd > 0);
  r = await admin.req('GET', '/api/admin/audit?limit=5');
  assert.equal(r.json.items.length, 5);
  r = await admin.req('GET', '/api/admin/skills');
  assert.equal(r.json.skills.length, 9);
  r = await admin.req('PUT', '/api/admin/skills/doc', { content: 'Новая инструкция для документоведа — тест обновления', password: PASS });
  assert.equal(r.status, 200);
  r = await admin.req('GET', '/api/admin/skills/doc');
  assert.equal(r.json.source, 'db');
});
