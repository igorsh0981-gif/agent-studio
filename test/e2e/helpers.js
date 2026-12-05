'use strict';
// Общие помощники e2e Agent Studio v5: учётные записи, API-сессии со step-up паролем,
// ожидание статусов прогона, чтение SSE, виртуальный аутентификатор WebAuthn, контроль консоли.
//
// Лимиты запросов. Сервер ограничивает вход паролем 10 запросами в минуту с одного IP, приём приглашений —
// 10 в минуту, всё остальное — 600 в минуту, и блокирует вход после серии неудач по паре «почта + IP».
// Адрес клиента — адрес сокета (X-Real-IP учитывается только на Railway или при TRUST_X_REAL_IP=1),
// поэтому в e2e все запросы идут с 127.0.0.1 и делят одни лимиты. Чтобы набор был детерминированным:
//  • сессии кэшируются: каждый пользователь входит паролем один раз за прогон (cookie sid переиспользуется,
//    перед использованием проверяется через /api/auth/state); «настоящие» входы — только там, где их проверяют;
//  • участники без особого состояния берутся из небольшого пула (poolUser);
//  • сценарий блокировки после серии неудач идёт на отдельном сервере с TRUST_X_REAL_IP=1 (10-mock-variants).
// Каждому тесту всё равно выдаётся свой X-Real-IP: если набор запущен с TRUST_X_REAL_IP=1, тесты не делят лимиты.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const base = require('@playwright/test');

// Chromium в Linux при локали POSIX (LANG не задан, как в песочнице) не может перевести кириллическое
// имя из <a download="Требования.md"> в кодировку ФС и называет файл «download». Это свойство окружения,
// а не студии: браузер запускается после загрузки этого модуля и наследует переменные процесса.
if (!/utf-?8/i.test(process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || '')) process.env.LC_ALL = 'C.UTF-8';

const { expect } = base;
const BASE_URL = 'http://localhost:3210';
const SETUP_TOKEN = 'e2e-setup-token';
const ADMIN = { name: 'Админ Тестов', email: 'admin@e2e.uz', password: 'Adm1n-E2E-Passw0rd' };
const MEMBER_PASSWORD = 'Member-E2E-Passw0rd';

// Чувствительные данные из задания: ни одно из этих значений не должно уйти на сервер.
const SENSITIVE = {
  phone: '+998 90 123 45 67',
  card: '8600 1234 5678 9012',
  email: 'ivan.petrov@nbu.uz',
  pinfl: '31234567890123',
};
// Формы, в которых значение может «просочиться» (без пробелов и т. п.)
const SENSITIVE_FORMS = [
  SENSITIVE.phone, '998901234567', '901234567',
  SENSITIVE.card, '8600123456789012',
  SENSITIVE.email,
  SENSITIVE.pinfl,
];
const SENSITIVE_TASK = `Блокировка карты клиента в Milliy 3.0. Карта ${SENSITIVE.card}, телефон ${SENSITIVE.phone}, `
  + `email ${SENSITIVE.email}, ПИНФЛ ${SENSITIVE.pinfl}. Нужны требования, API и прототип экрана.`;

/**
 * Длинная задача без персональных данных: мок повторяет текст задачи в ответе каждого агента,
 * поэтому шаги «стримятся» дольше (≈ 2–3 с на шаг при MOCK_DELAY_MS=8) — хватает времени
 * остановить прогон или перезагрузить страницу посреди работы, не полагаясь на sleep.
 */
function longTask(title, chars = 6000) {
  const unit = 'Требование: экран истории операций с фильтрами по дате, сумме и типу, выгрузка в PDF. ';
  return `${title}. ${unit.repeat(Math.ceil(chars / unit.length))}`.slice(0, chars);
}

/**
 * Тест, который сейчас падает из-за ошибки на сервере (server/**, shared/** — не в зоне QA).
 * По умолчанию помечается test.fixme; E2E_RUN_FIXME=1 запускает его, чтобы воспроизвести дефект.
 */
function serverBug(t, reason) {
  t.fixme(!process.env.E2E_RUN_FIXME, `Дефект сервера: ${reason}`);
}

let ipSeq = 0;
function ipFor(key) {
  const h = crypto.createHash('sha256').update(String(key)).digest();
  return `10.${h[0]}.${h[1]}.${(h[2] % 250) + 1}`;
}
/** Новый «клиентский» IP для дополнительного контекста внутри теста. */
function freshIp() { ipSeq += 1; return ipFor(`${process.pid}:${Date.now()}:${ipSeq}`); }

const IP_HEADER = 'X-Real-IP';
const GLOBAL_RESERVE = 230; // запросов в общем лимите (600/мин), которых хватает на самый «тяжёлый» тест
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const test = base.test.extend({
  // Свой IP на каждый тест — см. комментарий в начале файла.
  extraHTTPHeaders: async ({ extraHTTPHeaders }, use, testInfo) => {
    await use({ ...(extraHTTPHeaders || {}), [IP_HEADER]: ipFor(`${testInfo.testId}:${testInfo.retry}`) });
  },
  // Перед тестом: если в общем лимите сервера мало запросов, ждём начала нового окна —
  // по заголовкам x-ratelimit-remaining / x-ratelimit-reset самого сервера, а не фиксированной паузой.
  rateGuard: [async ({ playwright, extraHTTPHeaders }, use, testInfo) => {
    const ctx = await playwright.request.newContext({ baseURL: BASE_URL, extraHTTPHeaders });
    try {
      const r = await ctx.get('/healthz').catch(() => null);
      const st = r ? await ctx.get('/api/auth/state').catch(() => null) : null;
      const rem = st ? Number(st.headers()['x-ratelimit-remaining']) : NaN;
      const reset = st ? Number(st.headers()['x-ratelimit-reset']) : NaN;
      if (Number.isFinite(rem) && rem < GLOBAL_RESERVE && Number.isFinite(reset)) {
        testInfo.annotations.push({ type: 'rate-limit', description: `ожидание окна лимита ${reset} с (осталось ${rem})` });
        await sleep((reset + 1) * 1000);
      }
    } finally { await ctx.dispose(); }
    await use();
  }, { auto: true }],
});

// ── Кэш сессий (см. комментарий в начале файла) ─────────────────────────────
// Файл лежит в test-results: Playwright очищает этот каталог в начале каждого запуска.
const SESS_FILE = path.join(__dirname, '..', '..', 'test-results', '.e2e-sessions.json');
let sessDb = null;
function sdb() {
  if (!sessDb) { try { sessDb = JSON.parse(fs.readFileSync(SESS_FILE, 'utf8')); } catch { sessDb = { sessions: {}, pool: {} }; } }
  return sessDb;
}
function sflush() {
  try { fs.mkdirSync(path.dirname(SESS_FILE), { recursive: true }); fs.writeFileSync(SESS_FILE, JSON.stringify(sdb())); } catch { /* только кэш */ }
}
const skey = (email) => String(email).toLowerCase();
function remember(email, sid) { if (sid) { sdb().sessions[skey(email)] = sid; sflush(); } }
function recall(email) { return sdb().sessions[skey(email)] || null; }
function forget(email) { delete sdb().sessions[skey(email)]; sflush(); }
const sidCookie = (sid) => ({ name: 'sid', value: sid, domain: 'localhost', path: '/', httpOnly: true, sameSite: 'Strict', secure: false, expires: -1 });
async function sidOf(ctx) { const c = (await ctx.storageState()).cookies.find((x) => x.name === 'sid'); return c ? c.value : null; }

// Узкие лимиты отдельных маршрутов (на один IP): вход паролем и приём приглашения — 10/мин, создание
// прогона — 20/мин. Учитываем свои запросы скользящим окном и при необходимости ждём, пока окно освободится.
const GATES = { login: 9, accept: 9, runs: 18 };
async function gate(kind, n = 1) {
  const db = sdb();
  db.gates = db.gates || {};
  const arr = (db.gates[kind] = db.gates[kind] || []);
  for (;;) {
    const t = Date.now();
    while (arr.length && t - arr[0] > 61_000) arr.shift();
    if (arr.length + n <= GATES[kind] || !arr.length) break;
    await sleep(arr[0] + 61_000 - t + 50);
  }
  for (let i = 0; i < n; i++) arr.push(Date.now());
  sflush();
}

/**
 * «Прошло 5 минут»: сервер открывает окно step-up на 5 минут после входа и после подтверждения паролем
 * или passkey. Чтобы проверять сам запрос подтверждения детерминированно, тест закрывает это окно
 * в БД тестового сервера (DATA_DIR из playwright.config.js или отдельного сервера из 10-mock-variants).
 */
const E2E_DATA_DIR = '/tmp/e2e-data';
function expireStepup(email, dataDir = E2E_DATA_DIR) {
  const Database = require('better-sqlite3');
  const db = new Database(path.join(dataDir, 'studio.db'));
  try {
    db.pragma('busy_timeout = 5000');
    db.prepare('UPDATE sessions SET stepup_until = NULL WHERE user_id IN (SELECT id FROM users WHERE lower(email) = lower(?))').run(email);
  } finally { db.close(); }
}

// ── API ─────────────────────────────────────────────────────────────────────
function wrapSession(ctx, csrf, user, password) {
  const call = async (method, path, data, { stepup = false, expectOk = true, csrf: sendCsrf = true } = {}) => {
    const body = stepup ? { ...(data || {}), password } : data;
    const headers = sendCsrf && csrf ? { 'X-CSRF-Token': csrf } : {};
    const res = await ctx.fetch(path, { method, headers, data: body });
    let json = null;
    try { json = await res.json(); } catch { json = null; }
    if (expectOk && !res.ok()) throw new Error(`${method} ${path} → ${res.status()} ${JSON.stringify(json)}`);
    return { status: res.status(), json, headers: res.headers() };
  };
  return {
    ctx, csrf, user, password,
    get: (p, o) => call('GET', p, undefined, o),
    post: (p, d = {}, o) => call('POST', p, d, o),
    patch: (p, d = {}, o) => call('PATCH', p, d, o),
    put: (p, d = {}, o) => call('PUT', p, d, o),
    del: (p, o) => call('DELETE', p, undefined, o),
    dispose: () => ctx.dispose(),
  };
}

async function newApiContext(playwright, ip = freshIp(), sid = null) {
  return playwright.request.newContext({
    baseURL: BASE_URL, extraHTTPHeaders: { [IP_HEADER]: ip },
    ...(sid ? { storageState: { cookies: [sidCookie(sid)], origins: [] } } : {}),
  });
}

/** Создаёт администратора через API, если студия ещё не настроена (например, при запуске одного файла). */
async function ensureAdmin(playwright) {
  const ctx = await newApiContext(playwright);
  try {
    const st = await (await ctx.get('/api/auth/state')).json();
    if (st.setupRequired) {
      const r = await ctx.post('/api/setup', { data: { token: SETUP_TOKEN, email: ADMIN.email, name: ADMIN.name, password: ADMIN.password } });
      if (!r.ok()) throw new Error(`setup: ${r.status()} ${await r.text()}`);
      remember(ADMIN.email, await sidOf(ctx));
    }
  } finally { await ctx.dispose(); }
}

/** Настоящий вход паролем (запоминает сессию). Для проверок самого входа и там, где нужна отдельная сессия. */
async function apiLogin(playwright, creds, ip) {
  await gate('login');
  const ctx = await newApiContext(playwright, ip);
  const r = await ctx.post('/api/auth/login', { data: { email: creds.email, password: creds.password } });
  if (!r.ok()) { const t = await r.text(); await ctx.dispose(); throw new Error(`login ${creds.email}: ${r.status()} ${t}`); }
  const j = await r.json();
  remember(creds.email, await sidOf(ctx));
  return wrapSession(ctx, j.csrf, j.user, creds.password);
}

/** API-сессия пользователя: из кэша (если ещё жива) или новым входом. */
async function sessionFor(playwright, creds) {
  const sid = recall(creds.email);
  if (sid) {
    const ctx = await newApiContext(playwright, freshIp(), sid);
    const st = await (await ctx.get('/api/auth/state')).json();
    if (st.user && skey(st.user.email) === skey(creds.email)) return wrapSession(ctx, st.csrf, st.user, creds.password);
    await ctx.dispose();
    forget(creds.email);
  }
  return apiLogin(playwright, creds);
}

async function adminApi(playwright) {
  await ensureAdmin(playwright);
  return sessionFor(playwright, ADMIN);
}

let userSeq = 0;
function uniqueEmail(prefix) { userSeq += 1; return `${prefix}.${Date.now().toString(36)}${userSeq}@e2e.uz`; }

/** Приглашение (step-up паролем админа). → { token, link, invite } */
async function createInvite(admin, { email, role = 'member', monthlyBudgetUsd } = {}) {
  const body = { email, role };
  if (monthlyBudgetUsd !== undefined) body.monthlyBudgetUsd = monthlyBudgetUsd;
  const r = await admin.post('/api/admin/invites', body, { stepup: true });
  const link = r.json.link;
  return { link, token: decodeURIComponent(link.split('#invite=')[1]), invite: r.json.invite };
}

/** Пользователь «под ключ»: приглашение + принятие через API (сессия из принятия запоминается). → { email, password, name, role, id } */
async function createUser(playwright, admin, { role = 'member', prefix = role, name } = {}) {
  const email = uniqueEmail(prefix);
  const { token } = await createInvite(admin, { email, role });
  await gate('accept');
  const ctx = await newApiContext(playwright);
  try {
    const nm = name || `Тест ${prefix} ${userSeq}`;
    const r = await ctx.post('/api/invites/accept', { data: { token, name: nm, password: MEMBER_PASSWORD } });
    if (!r.ok()) throw new Error(`accept: ${r.status()} ${await r.text()}`);
    const j = await r.json();
    remember(email, await sidOf(ctx));
    return { email, password: MEMBER_PASSWORD, name: j.user.name, role, id: j.user.id };
  } finally { await ctx.dispose(); }
}

/** Участник из пула (m1, m2 …): для тестов, которым не важно его состояние. Создаётся один раз за прогон. */
async function poolUser(playwright, admin, key) {
  const pool = sdb().pool;
  if (!pool[key]) {
    pool[key] = await createUser(playwright, admin, { prefix: `pool-${key}`, name: `Участник ${key.toUpperCase()}` });
    sflush();
  }
  return pool[key];
}

async function getRun(api, runId) {
  return (await api.get(`/api/runs/${encodeURIComponent(runId)}`)).json;
}

/** Ждать статуса прогона (опрос API). */
async function waitRunStatus(api, runId, statuses, timeout = 60_000) {
  const want = Array.isArray(statuses) ? statuses : [statuses];
  let last = null;
  await expect.poll(async () => { last = await getRun(api, runId); return last.run.status; }, {
    timeout, intervals: [250, 500, 1000],
    message: `статус прогона ${runId} ∈ ${want.join(',')}`,
  }).toMatch(new RegExp(`^(${want.join('|')})$`));
  return last;
}

/** Прогон через API: task передаётся как есть (в тестах API используем безопасный текст или токены). */
async function createRunApi(api, task, opts = {}) {
  await gate('runs');
  const r = await api.post('/api/runs', { task, mode: 'auto', depth: 'standard', visibility: 'private', ...opts });
  return r.json.run;
}

async function approveApi(api, runId, removeSteps = []) {
  return (await api.post(`/api/runs/${encodeURIComponent(runId)}/approve`, { via: 'web', removeSteps }, { stepup: true })).json.run;
}

// ── Браузер ─────────────────────────────────────────────────────────────────
/**
 * Вход в браузерном контексте без формы: сессия из кэша (cookie sid) или вход через API,
 * затем открыть hash. fresh — отдельная новая сессия (когда тест проверяет закрытие других сессий).
 */
async function loginInPage(page, creds, hash = '#studio', { origin = '', fresh = false } = {}) {
  let ok = false;
  const sid = fresh ? null : recall(creds.email);
  if (sid) {
    await page.context().addCookies([sidCookie(sid)]);
    const st = await (await page.request.get(`${origin || BASE_URL}/api/auth/state`)).json();
    ok = !!(st.user && skey(st.user.email) === skey(creds.email));
    if (!ok) forget(creds.email);
  }
  if (!ok) {
    await gate('login');
    const r = await page.request.post(`${origin || BASE_URL}/api/auth/login`, { data: { email: creds.email, password: creds.password } });
    expect(r.ok(), `вход ${creds.email}: ${r.status()} ${r.ok() ? '' : await r.text()}`).toBeTruthy();
    if (!fresh) remember(creds.email, (await page.context().cookies()).find((c) => c.name === 'sid')?.value);
  }
  // Если SPA уже открыта, смена одного hash не перезагрузит её — уходим на пустую страницу
  if (page.url() !== 'about:blank') await page.goto('about:blank');
  await page.goto(`${origin}/${hash}`);
  await expect(page.locator('#root .app, #root .page').first()).toBeVisible();
}

/** Вход через форму. */
async function uiLogin(page, creds) {
  // Свежая загрузка: если SPA уже открыта, отложенная смена экрана могла бы перерисовать форму во время ввода
  if (page.url() !== 'about:blank') await page.goto('about:blank');
  await page.goto('/#login');
  const form = page.locator('#login-form');
  await form.locator('input[name=email]').fill(creds.email);
  await form.locator('input[name=password]').fill(creds.password);
  await gate('login');
  await form.locator('button[type=submit]').click();
}

async function newContextWithIp(browser, opts = {}) {
  return browser.newContext({ baseURL: BASE_URL, ...opts, extraHTTPHeaders: { ...(opts.extraHTTPHeaders || {}), [IP_HEADER]: freshIp() } });
}

const IGNORED_RESOURCES = /fonts\.googleapis\.com|fonts\.gstatic\.com|telegram\.org/;
/**
 * Собирает ошибки страницы: исключения JS и console.error.
 * Ошибки загрузки внешних шрифтов (песочница без интернета) игнорируются всегда;
 * allow — дополнительные ожидаемые ошибки ресурсов (например, 403 step-up или 401 при неверном пароле).
 */
function watchConsole(page, { allow = [] } = {}) {
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    const url = (m.location() && m.location().url) || '';
    if (IGNORED_RESOURCES.test(url) || IGNORED_RESOURCES.test(text)) return;
    if (/Failed to load resource/.test(text) && allow.some((re) => re.test(url) || re.test(text))) return;
    errors.push(`console.error: ${text}${url ? ` @ ${url}` : ''}`);
  });
  return errors;
}

/** Ввод пароля в диалоге «Подтвердите действие» (step-up без passkey). */
async function confirmWithPassword(page, password) {
  const dlg = page.locator('.m-card', { hasText: 'Подтвердите действие' });
  await expect(dlg).toBeVisible();
  await dlg.locator('input[type=password]').fill(password);
  await dlg.locator('button[type=submit]').click();
  await expect(dlg).toBeHidden();
}

/** Отправка задачи из дока студии. Возвращает тело POST /api/runs и id прогона. */
async function sendTask(page, task) {
  await page.locator('#dock-input').fill(task);
  await gate('runs');
  const [req, res] = await Promise.all([
    page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/runs'),
    page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/runs'),
    page.locator('#send-btn').click(),
  ]);
  expect(res.status(), 'POST /api/runs').toBe(200);
  const run = (await res.json()).run;
  await expect(page).toHaveURL(new RegExp(`#run=${run.id}$`));
  return { body: req.postDataJSON(), raw: req.postData() || '', run };
}

const planCard = (page) => page.locator('.plan-card.active');

/**
 * Утвердить план в UI. creds — пользователь без passkey: окно step-up закрывается (expireStepup),
 * поэтому сервер обязательно запросит пароль, и тест вводит его в диалоге «Подтвердите действие».
 * Без creds — ожидается, что подтверждение не потребуется (passkey/открытое окно step-up).
 */
async function approvePlanUi(page, creds) {
  const card = planCard(page);
  await expect(card).toBeVisible({ timeout: 30_000 });
  if (creds) expireStepup(creds.email);
  const approveReq = page.waitForRequest((r) => r.method() === 'POST' && /\/approve$/.test(new URL(r.url()).pathname));
  await card.getByRole('button', { name: 'Утвердить и запустить' }).click();
  if (creds) await confirmWithPassword(page, creds.password);
  const req = await approveReq;
  await expect(page.locator('.toast', { hasText: 'План утверждён' })).toBeVisible({ timeout: 15_000 });
  return req;
}

async function waitRunDoneUi(page, timeout = 75_000) {
  await expect(page.locator('.pkg-title', { hasText: 'Финальный пакет' })).toBeVisible({ timeout });
}

/** Повтор событий прогона через SSE до маркера «sync» (выполняется в странице с её cookie). */
async function sseReplay(page, runId) {
  const text = await page.evaluate(async (id) => {
    const ctrl = new AbortController();
    const res = await fetch(`/api/runs/${encodeURIComponent(id)}/events`, { signal: ctrl.signal, headers: { Accept: 'text/event-stream' } });
    if (!res.ok) return `HTTP ${res.status}`;
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let out = '';
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      out += dec.decode(value, { stream: true });
      if (out.includes('event: sync\n')) break;
    }
    ctrl.abort();
    return out;
  }, runId);
  return parseSse(text);
}

function parseSse(text) {
  const events = [];
  for (const block of String(text).split('\n\n')) {
    let type = 'message'; let id = null; const data = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) type = line.slice(7);
      else if (line.startsWith('id: ')) id = Number(line.slice(4));
      else if (line.startsWith('data: ')) data.push(line.slice(6));
    }
    if (!data.length) continue;
    let d = data.join('\n');
    try { d = JSON.parse(d); } catch { /* текст */ }
    events.push({ id, type, data: d });
  }
  return { raw: text, events };
}

function expectNoSensitive(text, where) {
  for (const v of SENSITIVE_FORMS) {
    expect(String(text).includes(v), `${where}: найдено исходное значение «${v}»`).toBeFalsy();
  }
}

// ── WebAuthn ─────────────────────────────────────────────────────────────────
async function addVirtualAuthenticator(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable', { enableUI: false });
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return {
    cdp, authenticatorId,
    credentials: async () => (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials,
  };
}

// ── Файлы ───────────────────────────────────────────────────────────────────
/** Минимальный разбор ZIP (метод STORE, как в public/js/zip.js) с проверкой CRC. → [{ name, text }] */
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('ZIP: нет EOCD');
  const total = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let k = 0; k < total; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('ZIP: битый central directory');
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const size = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nlen).toString('utf8');
    if (buf.readUInt32LE(off) !== 0x04034b50) throw new Error(`ZIP: нет локального заголовка у ${name}`);
    const lnlen = buf.readUInt16LE(off + 26);
    const lxlen = buf.readUInt16LE(off + 28);
    const data = buf.slice(off + 30 + lnlen + lxlen, off + 30 + lnlen + lxlen + size);
    if (method !== 0) throw new Error(`ZIP: неожиданный метод ${method}`);
    if ((zlib.crc32(data) >>> 0) !== crc) throw new Error(`ZIP: CRC не совпал у ${name}`);
    out.push({ name, text: data.toString('utf8') });
    p += 46 + nlen + xlen + clen;
  }
  return out;
}

async function downloadText(download) {
  const p = await download.path();
  return fs.readFileSync(p);
}

module.exports = {
  test, expect, BASE_URL, SETUP_TOKEN, ADMIN, MEMBER_PASSWORD, SENSITIVE, SENSITIVE_FORMS, SENSITIVE_TASK, longTask,
  serverBug, IP_HEADER, gate, expireStepup, sleep, ipFor, freshIp, newApiContext, ensureAdmin, apiLogin, sessionFor, adminApi, uniqueEmail, createInvite,
  createUser, poolUser, forget,
  getRun, waitRunStatus, createRunApi, approveApi,
  loginInPage, uiLogin, newContextWithIp, watchConsole, confirmWithPassword, sendTask, planCard, approvePlanUi, waitRunDoneUi,
  sseReplay, parseSse, expectNoSensitive, addVirtualAuthenticator, readZip, downloadText,
};
