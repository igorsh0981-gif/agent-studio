'use strict';
// 9. Дымовые проверки безопасности через API (request): CSRF, 401/403, sandbox-CSP прототипа, cookie,
// заголовки, XSS в задаче, обход лимита входа через X-Forwarded-For.
const {
  test, expect, ADMIN, adminApi, sessionFor, poolUser, createRunApi, waitRunStatus, approveApi,
  newApiContext, freshIp, gate, loginInPage, watchConsole, sendTask, planCard,
} = require('./helpers');

test.describe('Безопасность', () => {
  let admin;
  let doneRun;
  test.beforeAll(async ({ playwright }) => {
    admin = await adminApi(playwright);
    doneRun = await createRunApi(admin, 'Безопасность: прототип экрана блокировки карты', { depth: 'quick' });
    await waitRunStatus(admin, doneRun.id, 'awaiting_approval');
    await approveApi(admin, doneRun.id);
    doneRun = await waitRunStatus(admin, doneRun.id, 'done');
  });
  test.afterAll(async () => { await admin.dispose(); });

  test('изменяющие запросы без X-CSRF-Token (и с чужим токеном) отклоняются 403 csrf; сессия не затрагивается', async () => {
    const id = doneRun.run.id;
    const step = doneRun.steps[0].id;
    const calls = [
      ['POST', '/api/runs', { task: 'CSRF: прогон без токена', mode: 'auto' }],
      ['PATCH', `/api/runs/${id}`, { visibility: 'team' }],
      ['DELETE', `/api/runs/${id}`, { password: ADMIN.password }],
      ['POST', `/api/runs/${id}/stop`, {}],
      ['POST', `/api/runs/${id}/approve`, { via: 'web', password: ADMIN.password }],
      ['POST', `/api/runs/${id}/steps/${step}/rerun`, {}],
      ['POST', '/api/admin/invites', { email: 'csrf@e2e.uz', role: 'admin', password: ADMIN.password }],
      ['PATCH', `/api/admin/users/${admin.user.id}`, { monthlyBudgetUsd: 1, password: ADMIN.password }],
      ['PUT', '/api/admin/settings', { defaultUserBudgetUsd: 1, password: ADMIN.password }],
      ['PUT', '/api/admin/skills/doc', { content: 'x'.repeat(40), password: ADMIN.password }],
      ['POST', '/api/me/password', { current: ADMIN.password, next: 'Hijacked-Passw0rd-1' }],
      ['POST', '/api/auth/passkey/register/options', {}],
      ['POST', '/api/auth/logout-all', {}],
      ['POST', '/api/auth/logout', {}],
    ];
    await gate('runs', 2); // POST /api/runs без токена тоже считается лимитом маршрута
    for (const [method, path, data] of calls) {
      for (const token of [null, 'forged-token']) {
        const res = await admin.ctx.fetch(path, { method, data, headers: token ? { 'X-CSRF-Token': token } : {} });
        expect(res.status(), `${method} ${path} (${token || 'без токена'})`).toBe(403);
        expect((await res.json()).error.code, `${method} ${path}`).toBe('csrf');
      }
    }
    // Ничего не изменилось, сессия жива
    const st = (await admin.get('/api/auth/state')).json;
    expect(st.user.email).toBe(ADMIN.email);
    expect((await admin.get(`/api/runs/${id}`)).json.run.visibility).toBe('private');
  });

  test('без входа: /api/runs и прочие закрытые ресурсы → 401; участник в админских API → 403', async ({ playwright }) => {
    const anon = await newApiContext(playwright);
    await gate('runs');
    for (const [method, path] of [['GET', '/api/runs'], ['POST', '/api/runs'], ['GET', '/api/me'], ['GET', '/api/agents'],
      ['GET', `/api/runs/${doneRun.run.id}`], ['GET', `/api/runs/${doneRun.run.id}/events`], ['GET', `/api/runs/${doneRun.run.id}/bundle`],
      ['GET', `/api/artifacts/${doneRun.artifacts[0].id}`], ['GET', '/api/admin/users'], ['POST', '/api/auth/stepup/options']]) {
      const r = await anon.fetch(path, { method, data: method === 'POST' ? {} : undefined });
      expect(r.status(), `${method} ${path}`).toBe(401);
      const j = await r.json();
      expect(j.error.code).toBe('unauthorized');
      expect(r.headers()['cache-control']).toBe('no-store');
    }
    const proto = doneRun.artifacts.find((a) => a.kind === 'html');
    expect((await anon.get(`/proto/${proto.id}`)).status()).toBe(401);
    // Несуществующее приглашение и повторная настройка
    expect((await anon.post('/api/invites/check', { data: { token: 'not-a-real-token' } })).status()).toBe(404);
    expect((await anon.post('/api/setup', { data: { token: 'x', email: 'a@b.uz', name: 'AB', password: 'Some-Long-Passw0rd' } })).status()).toBe(409);
    await anon.dispose();

    const user = await poolUser(playwright, admin, 'm2');
    const m = await sessionFor(playwright, user);
    for (const [method, path] of [['GET', '/api/admin/users'], ['GET', '/api/admin/audit'], ['GET', '/api/admin/usage'], ['GET', '/api/admin/skills'],
      ['POST', '/api/admin/invites'], ['PUT', '/api/admin/settings'], ['PATCH', `/api/admin/users/${user.id}`]]) {
      const r = await m.ctx.fetch(path, { method, headers: { 'X-CSRF-Token': m.csrf }, data: method === 'GET' ? undefined : { role: 'admin', email: 'x@e2e.uz', password: user.password } });
      expect(r.status(), `${method} ${path}`).toBe(403);
      expect((await r.json()).error.code).toBe('forbidden');
    }
    // Участник не может сделать себя админом и не видит чужое через scope=all
    const runs = (await m.get('/api/runs?scope=all')).json.runs;
    expect(runs.map((r) => r.id)).not.toContain(doneRun.run.id);
    await m.dispose();
  });

  test('HTML-прототип /proto/<id>: CSP sandbox без allow-same-origin, только своё встраивание', async () => {
    const proto = doneRun.artifacts.find((a) => a.kind === 'html');
    const r = await admin.ctx.get(`/proto/${proto.id}?embed=1`);
    expect(r.status()).toBe(200);
    expect(r.headers()['content-type']).toContain('text/html');
    const csp = r.headers()['content-security-policy'];
    expect(csp.startsWith('sandbox allow-scripts allow-forms;'), csp).toBeTruthy();
    expect(csp).not.toContain('allow-same-origin');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).not.toContain('connect-src');
    expect(r.headers()['x-frame-options']).toBe('SAMEORIGIN');
    expect(r.headers()['cache-control']).toBe('no-store');
    expect(await r.text()).toContain('<h1>Прототип</h1>');
    // Не-HTML артефакт через /proto не отдаётся
    const md = doneRun.artifacts.find((a) => a.kind === 'md');
    expect((await admin.ctx.get(`/proto/${md.id}`)).status()).toBe(404);
  });

  test('cookie сессии: HttpOnly, SameSite=Strict; заголовки безопасности', async ({ playwright }) => {
    const ctx = await newApiContext(playwright);
    await gate('login');
    const r = await ctx.post('/api/auth/login', { data: { email: ADMIN.email, password: ADMIN.password } });
    expect(r.status()).toBe(200);
    const sc = r.headersArray().filter((h) => h.name.toLowerCase() === 'set-cookie').map((h) => h.value).find((v) => v.startsWith('sid='));
    expect(sc).toBeTruthy();
    expect(sc).toMatch(/HttpOnly/i);
    expect(sc).toMatch(/SameSite=Strict/i);
    expect(sc).toMatch(/Path=\//i);
    const body = await r.json();
    expect(JSON.stringify(body)).not.toContain('password');
    expect(body.user.passwordHash).toBeUndefined();
    const st = await ctx.get('/api/auth/state');
    expect(st.headers()['cache-control']).toBe('no-store');
    expect(st.headers()['x-content-type-options']).toBe('nosniff');
    expect(st.headers()['referrer-policy']).toBeTruthy();
    await ctx.dispose();
  });

  test('XSS: HTML в задаче показывается текстом, ничего не исполняется', async ({ page }) => {
    const errors = watchConsole(page);
    await loginInPage(page, ADMIN);
    await page.evaluate(() => { window.__xss = 0; });
    const payload = 'XSS-проверка <img src=x onerror="window.__xss=1"> <script>window.__xss=2</script> **жирный** [КАРТА-99]';
    await sendTask(page, payload);
    const bubble = page.locator('.msg.me .bub').first();
    await expect(bubble).toContainText('<img src=x onerror="window.__xss=1">');
    await expect(bubble.locator('img, script')).toHaveCount(0);
    await expect(bubble.locator('strong')).toHaveText('жирный');
    await expect(planCard(page)).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('.plan-card img, .plan-card script, .tb-t img')).toHaveCount(0);
    expect(await page.evaluate(() => window.__xss)).toBe(0);
    expect(errors).toEqual([]);
  });

  test('ограничение частоты входа нельзя обойти подменой X-Forwarded-For', async ({ playwright }) => {
    // Было: trustProxy: true (server/index.js:42) — request.ip брался из присланного клиентом X-Forwarded-For,
    // и лимит 10 входов/мин обходился сменой заголовка. Исправлено параллельно (trustProxy:false + util.clientIp).
    // Тест последний в файле: он исчерпывает лимит входа для 127.0.0.1 на минуту.
    await gate('login', 12); // дождаться пустого окна: проверяем ровно 11-й и 12-й запросы
    const ctx = await playwright.request.newContext({ baseURL: 'http://localhost:3210' });
    const statuses = [];
    const victim = `nobody-${Date.now()}@e2e.uz`;
    for (let i = 0; i < 12; i++) {
      const r = await ctx.post('/api/auth/login', { headers: { 'X-Forwarded-For': freshIp() }, data: { email: victim, password: `Guess-${i}-Passw0rd` } });
      statuses.push(r.status());
    }
    await ctx.dispose();
    // С одного сокета (один реальный клиент) не больше 10 входов в минуту, какой бы XFF он ни присылал
    expect(statuses.slice(10)).toEqual([429, 429]);
    expect(statuses.filter((x) => x !== 429).length).toBeLessThanOrEqual(10);
  });
});
