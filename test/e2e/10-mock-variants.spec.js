'use strict';
// 10. Ветки, которые требуют другого окружения сервера: блокировка входа после серии неудач
// (TRUST_X_REAL_IP=1, как на Railway, — иначе все запросы e2e идут с одного адреса и упираются в лимит
// 10 входов/мин раньше, чем срабатывает блокировка), и другого поведения мок-модели: доработка шага (MOCK_REWORK=1) и отклонение
// кода ревьюером (MOCK_CR_REJECT=1 → JARVIS добавляет шаг «Исправление кода по ревью»).
// playwright.config.js менять нельзя, поэтому файл сам поднимает отдельную пару «мок + сервер студии»
// на свободных портах с собственным DATA_DIR и останавливает её в конце.
// Здесь же — дефекты оркестратора, которые подвешивают или портят сервер: их нельзя воспроизводить на общем
// сервере набора (открытые — test.fixme, запуск с E2E_RUN_FIXME=1).
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const {
  test, expect, serverBug, longTask, watchConsole, confirmWithPassword, freshIp, MEMBER_PASSWORD, expireStepup,
} = require('./helpers');

const ROOT = path.join(__dirname, '..', '..');
const ADMIN = { name: 'Админ Варианты', email: 'admin@variants.uz', password: 'Variants-Adm1n-Pass' };

function healthy(base, timeout = 1500) {
  return new Promise((resolve) => {
    const req = http.get(`${base.replace('localhost', '127.0.0.1')}/healthz`, { timeout }, (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

/** Отдельная пара процессов «мок Anthropic + сервер студии». */
async function startStack(testInfo, { port, mockPort, mockEnv = {}, appEnv = {} }) {
  const dataDir = `/tmp/e2e-data-variants-${port}`;
  fs.rmSync(dataDir, { recursive: true, force: true });
  const log = fs.openSync(testInfo.outputPath(`stack-${port}.log`), 'a');
  const mock = spawn(process.execPath, ['scripts/mock-anthropic.js'], {
    cwd: ROOT, stdio: ['ignore', log, log],
    env: { ...process.env, MOCK_PORT: String(mockPort), MOCK_DELAY_MS: '8', ...mockEnv },
  });
  const app = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT, stdio: ['ignore', log, log],
    env: {
      ...process.env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${mockPort}`, SETUP_TOKEN: 'e2e-variants-token',
      DATA_DIR: dataDir, PORT: String(port), ORIGIN: `http://localhost:${port}`, RP_ID: 'localhost', ...appEnv,
    },
  });
  const base = `http://localhost:${port}`;
  await expect.poll(() => healthy(base), { timeout: 20_000, message: `сервер ${base} поднялся` }).toBe(true);
  return {
    base,
    async stop() {
      for (const p of [app, mock]) { try { p.kill('SIGKILL'); } catch { /* уже остановлен */ } }
      fs.closeSync(log);
    },
  };
}

/** API-сессия администратора на отдельном сервере (setup + login). */
async function stackAdmin(playwright, base) {
  const ctx = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: { 'X-Real-IP': freshIp() } });
  const st = await (await ctx.get('/api/auth/state')).json();
  if (st.setupRequired) {
    const s = await ctx.post('/api/setup', { data: { token: 'e2e-variants-token', email: ADMIN.email, name: ADMIN.name, password: ADMIN.password } });
    expect(s.ok()).toBeTruthy();
  }
  const r = await ctx.post('/api/auth/login', { data: { email: ADMIN.email, password: ADMIN.password } });
  const { csrf } = await r.json();
  const call = async (method, p, data) => {
    const res = await ctx.fetch(p, { method, data, headers: { 'X-CSRF-Token': csrf } });
    return { status: res.status(), json: await res.json().catch(() => null) };
  };
  return { ctx, csrf, call, get: (p) => call('GET', p), post: (p, d = {}) => call('POST', p, d) };
}

async function pollRun(api, id, pred, timeout = 60_000) {
  let last;
  await expect.poll(async () => { last = (await api.get(`/api/runs/${id}`)).json; return pred(last); }, { timeout, intervals: [40, 60, 100] }).toBe(true);
  return last;
}

test.describe('Блокировка входа после серии неудач (TRUST_X_REAL_IP=1)', () => {
  let stack;
  test.beforeAll(async ({}, testInfo) => {
    stack = await startStack(testInfo, { port: 3224, mockPort: 4224, appEnv: { TRUST_X_REAL_IP: '1' } });
  });
  test.afterAll(async () => { if (stack) await stack.stop(); });

  test('лимит частоты и блокировка: понятные сообщения в форме входа, верный пароль тоже не проходит', async ({ browser, playwright }) => {
    test.setTimeout(120_000);
    const api = await stackAdmin(playwright, stack.base);
    // Пользователь-жертва (приглашение + принятие)
    const email = `victim.${Date.now().toString(36)}@variants.uz`;
    const inv = await api.post('/api/admin/invites', { email, role: 'member', password: ADMIN.password });
    expect(inv.status).toBe(200);
    const token = decodeURIComponent(inv.json.link.split('#invite=')[1]);
    const acc = await playwright.request.newContext({ baseURL: stack.base, extraHTTPHeaders: { 'X-Real-IP': freshIp() } });
    expect((await acc.post(`/api/invites/${token}/accept`, { data: { name: 'Жертва Подбора', password: MEMBER_PASSWORD } })).status()).toBe(200);
    await acc.dispose();

    const attempt = async (ip, password) => {
      const ctx = await playwright.request.newContext({ baseURL: stack.base, extraHTTPHeaders: { 'X-Real-IP': ip } });
      const r = await ctx.post('/api/auth/login', { data: { email, password } });
      const out = { status: r.status(), body: await r.json().catch(() => null) };
      await ctx.dispose();
      return out;
    };
    const login = async (page, password) => {
      await page.goto(`${stack.base}/#login`);
      const form = page.locator('#login-form');
      await form.locator('input[name=email]').fill(email);
      await form.locator('input[name=password]').fill(password);
      await form.getByRole('button', { name: 'Войти' }).click();
      return form.locator('.form-err');
    };

    // Один адрес: 10 неудач, затем лимит частоты (429) — сообщение в форме
    const ipA = freshIp();
    for (let i = 0; i < 10; i++) expect((await attempt(ipA, `Wrong-Passw0rd-${i}`)).status, `попытка ${i + 1}`).toBe(401);
    const ctxA = await browser.newContext({ extraHTTPHeaders: { 'X-Real-IP': ipA } });
    const pA = await ctxA.newPage();
    const errA = await login(pA, MEMBER_PASSWORD);
    await expect(errA).toHaveText(/^Слишком много запросов\. Повторите через \d+ с$/);
    await ctxA.close();

    // Подбор с разных адресов: блокировка по почте (50 неудач в час)
    for (let k = 0; k < 4; k++) {
      const ip = freshIp();
      for (let i = 0; i < 10; i++) expect((await attempt(ip, `Spray-${k}-${i}-Passw0rd`)).status).toBe(401);
    }
    // Владелец входит с нового адреса с ВЕРНЫМ паролем — вход паролем заблокирован, подсказка про passkey
    const ctxF = await browser.newContext({ extraHTTPHeaders: { 'X-Real-IP': freshIp() } });
    const pF = await ctxF.newPage();
    const errors = watchConsole(pF, { allow: [/\/api\/auth\/login/] });
    const errF = await login(pF, MEMBER_PASSWORD);
    await expect(errF).toContainText('Слишком много неудачных попыток');
    await expect(errF).toContainText('заблокирован');
    await expect(errF).toContainText('Face ID');
    await expect(pF.locator('#send-btn')).toHaveCount(0);
    await ctxF.close();
    const locked = await attempt(freshIp(), MEMBER_PASSWORD);
    expect(locked.status).toBe(423);
    expect(locked.body.error.code).toBe('locked');
    // Журнал аудита
    const audit = (await api.get('/api/admin/audit?limit=200')).json.items;
    expect(audit.some((a) => a.action === 'auth.login_locked' && a.target === email)).toBeTruthy();
    expect(audit.filter((a) => a.action === 'auth.login_failed' && a.target === email).length).toBeGreaterThanOrEqual(50);
    await api.ctx.dispose();
    expect(errors).toEqual([]);
  });
});

test.describe('Мок: доработка шага и отклонение кода ревьюером', () => {
  let stack;
  test.beforeAll(async ({}, testInfo) => {
    stack = await startStack(testInfo, { port: 3221, mockPort: 4221, mockEnv: { MOCK_REWORK: '1', MOCK_CR_REJECT: '1' } });
  });
  test.afterAll(async () => { if (stack) await stack.stop(); });

  test('доработка «Контракты API» (раунд 2) и шаг «Исправление кода по ревью» после «ОТКЛОНИТЬ»', async ({ page, playwright }) => {
    test.setTimeout(120_000);
    const api = await stackAdmin(playwright, stack.base);
    const errors = watchConsole(page, { allow: [/\/approve$/] });
    const login = await page.request.post(`${stack.base}/api/auth/login`, { data: { email: ADMIN.email, password: ADMIN.password } });
    expect(login.ok()).toBeTruthy();
    await page.goto(`${stack.base}/#studio`);
    await page.locator('#dock-input').fill('Ветки мока: перевод P2P с картой на карту, нужен код и ревью');
    const created = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/runs'));
    await page.locator('#send-btn').click();
    const run = (await (await created).json()).run;
    await expect(page.locator('.plan-card.active')).toBeVisible({ timeout: 30_000 });
    expireStepup(ADMIN.email, '/tmp/e2e-data-variants-3221');
    await page.locator('.plan-card.active').getByRole('button', { name: 'Утвердить и запустить' }).click();
    await confirmWithPassword(page, ADMIN.password);

    // Доработка: замечание JARVIS и второй раунд
    const bad = page.locator('.review-msg.bad', { hasText: 'Контракты API' });
    await expect(bad).toBeVisible({ timeout: 60_000 });
    await expect(bad.locator('.rv-list')).toContainText('Нет кода ошибки 409');
    await expect(page.locator('.sep', { hasText: 'Доработка — Контракты API · раунд 2' })).toBeVisible();
    await expect(page.locator('.step-msg .mtag.fix', { hasText: 'доработка · раунд 2' })).toBeVisible();
    // Ревьюер отклонил код → новый шаг исправления
    await expect(page.locator('.log-line', { hasText: 'Ревьюер отклонил код — добавляю шаг исправления' })).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('.pipe .pnode', { hasText: 'Исправление кода по ревью' })).toBeVisible();
    await expect(page.locator('.pkg-title', { hasText: 'Финальный пакет' })).toBeVisible({ timeout: 60_000 });

    const d = (await api.get(`/api/runs/${run.id}`)).json;
    expect(d.run.status).toBe('done');
    const sa = d.steps.find((s) => s.agent === 'sa');
    expect(sa.round).toBe(2);
    expect(sa.review.accepted).toBe(true);
    const fix = d.steps.find((s) => s.planId === 'fix1');
    expect(fix, 'шаг исправления добавлен').toBeTruthy();
    expect(fix.agent).toBe('dev');
    expect(fix.status).toBe('accepted');
    expect(d.steps.filter((s) => s.planId === 'fix1')).toHaveLength(1); // ровно один раз за прогон
    expect(d.steps.every((s) => s.status === 'accepted')).toBeTruthy();
    expect(d.artifacts.filter((a) => a.stepId === sa.id).map((a) => a.version)).toEqual(expect.arrayContaining([1, 2]));
    await expect(page.locator('.pipe .pnode.done')).toHaveCount(d.steps.length);
    await api.ctx.dispose();
    expect(errors).toEqual([]);
  });
});

test.describe('Дефекты оркестратора (отдельный сервер)', () => {
  test('остановка во время приёмки: шаг не должен «приниматься без проверки» после остановки', async ({ playwright }, testInfo) => {
    // Регрессия: раньше ошибка reviewStep (AbortError от stop()) превращалась в accepted:true «Приёмка не
    // выполнена (…) — принято без проверки». Исправлено в 6d167eb (orchestrator.js:515 — проверка st.stopping).
    test.setTimeout(120_000);
    const stack = await startStack(testInfo, { port: 3222, mockPort: 4222, mockEnv: { MOCK_DELAY_MS: '150' } });
    try {
      const api = await stackAdmin(playwright, stack.base);
      const run = (await api.post('/api/runs', { task: 'Стоп во время приёмки: экран лимитов', mode: 'auto', depth: 'standard' })).json.run;
      await pollRun(api, run.id, (d) => d.run.status === 'awaiting_approval');
      expect((await api.post(`/api/runs/${run.id}/approve`, { via: 'web', password: ADMIN.password })).status).toBe(200);
      const atStop = await pollRun(api, run.id, (d) => d.steps.some((s) => s.status === 'review'));
      const reviewed = atStop.steps.find((s) => s.status === 'review');
      expect((await api.post(`/api/runs/${run.id}/stop`)).status).toBe(200);
      // Прерванный вызов приёмки завершается за миллисекунды; короткая пауза даёт оркестратору
      // дописать состояние шага (тест помечен fixme и проверяет именно это последействие).
      await new Promise((r) => setTimeout(r, 750));
      const after = (await api.get(`/api/runs/${run.id}`)).json;
      expect(after.run.status).toBe('stopped');
      const s = after.steps.find((x) => x.id === reviewed.id);
      expect(s.status, `шаг «${s.title}» после остановки; review=${JSON.stringify(s.review)}`).toBe('pending');
      await api.ctx.dispose();
    } finally { await stack.stop(); }
  });

  test('остановка и перезапуск другого шага: прерванный шаг не подвешивает сервер (быстрая глубина)', async ({ playwright }, testInfo) => {
    // orchestrator.js:619 (stop) и :653 (resumeAll) возвращают шаги в pending, не сбрасывая round.
    // runStep (orchestrator.js:377) начинает с round+1 > maxRounds и сразу выходит, шаг остаётся pending,
    // а execute() (orchestrator.js:314-338) бесконечно перезапускает его в цикле микрозадач — event loop
    // занят, сервер перестаёт отвечать на любые запросы.
    serverBug(test, 'stop()+rerun (и рестарт сервера) подвешивают процесс: шаг с round=maxRounds в pending (server/orchestrator.js:377, 619, 653)');
    test.setTimeout(120_000);
    const stack = await startStack(testInfo, { port: 3223, mockPort: 4223, mockEnv: { MOCK_DELAY_MS: '60' } });
    try {
      const api = await stackAdmin(playwright, stack.base);
      const run = (await api.post('/api/runs', { task: longTask('Зависание после остановки', 1500), mode: 'auto', depth: 'quick' })).json.run;
      await pollRun(api, run.id, (d) => d.run.status === 'awaiting_approval');
      expect((await api.post(`/api/runs/${run.id}/approve`, { via: 'web', password: ADMIN.password })).status).toBe(200);
      // Первый шаг принят, следующие (параллельные) — в работе
      const mid = await pollRun(api, run.id, (d) => d.steps.some((s) => s.status === 'accepted') && d.steps.some((s) => s.status === 'running'));
      const interrupted = mid.steps.filter((s) => s.status === 'running').map((s) => s.id);
      expect((await api.post(`/api/runs/${run.id}/stop`)).status).toBe(200);
      const stopped = (await api.get(`/api/runs/${run.id}`)).json;
      // Цель перезапуска — шаг, от которого прерванный шаг НЕ зависит
      const byPlan = new Map(stopped.steps.map((s) => [s.planId, s]));
      const resetSet = (t) => {
        const set = new Set([t.planId]);
        let grew = true;
        while (grew) { grew = false; for (const s of stopped.steps) if (!set.has(s.planId) && s.dependsOn.some((d) => set.has(d))) { set.add(s.planId); grew = true; } }
        return set;
      };
      const victim = stopped.steps.find((s) => interrupted.includes(s.id));
      const target = stopped.steps.find((t) => t.id !== victim.id && !resetSet(t).has(victim.planId) && byPlan.get(t.planId));
      expect(target, 'есть шаг для перезапуска, не затрагивающий прерванный').toBeTruthy();
      await expect.poll(async () => (await api.post(`/api/runs/${run.id}/steps/${target.id}/rerun`, {})).status, { timeout: 10_000 }).toBe(200);
      // Сервер обязан продолжать отвечать, а прогон — завершиться
      for (let i = 0; i < 5; i++) expect(await healthy(stack.base, 2000), `сервер отвечает (${i + 1})`).toBe(true);
      await pollRun(api, run.id, (d) => ['done', 'failed'].includes(d.run.status), 30_000);
      await api.ctx.dispose();
    } finally { await stack.stop(); }
  });
});
