'use strict';
const net = require('net');
// 7. Архив и профиль; восстановление прогона по SSE: перезагрузка страницы посреди прогона (повтор истории)
// и обрыв сети (EventSource переподключается с Last-Event-ID, без дублей).
const {
  test, expect, ADMIN, MEMBER_PASSWORD, longTask, adminApi, apiLogin, createUser, createRunApi, waitRunStatus, approveApi,
  getRun, expireStepup, loginInPage, newContextWithIp, watchConsole, confirmWithPassword, sendTask, approvePlanUi, waitRunDoneUi, downloadText,
} = require('./helpers');

test.describe('Архив и профиль', () => {
  let admin;
  let doneRun;
  test.beforeAll(async ({ playwright }) => {
    admin = await adminApi(playwright);
    doneRun = await createRunApi(admin, 'Архив-тест: экран кешбэка по карте', { depth: 'quick' });
    await waitRunStatus(admin, doneRun.id, 'awaiting_approval');
    await approveApi(admin, doneRun.id);
    await waitRunStatus(admin, doneRun.id, 'done');
  });
  test.afterAll(async () => { await admin.dispose(); });

  test('архив: «Мои/Команда/Все», поиск, артефакты, пакет, открыть в студии, удаление со step-up', async ({ page }) => {
    const errors = watchConsole(page, { allow: [/\/api\/runs\//] });
    const toDelete = await createRunApi(admin, 'Архив-удаление: черновик задачи');
    await waitRunStatus(admin, toDelete.id, 'awaiting_approval');
    await admin.post(`/api/runs/${toDelete.id}/reject`, {});

    await loginInPage(page, ADMIN);
    await page.locator('.hbtn[data-action="archive"]').click();
    const ov = page.locator('.arch-overlay');
    await expect(ov.getByRole('heading', { name: 'Архив прогонов' })).toBeVisible();
    await expect(ov.locator('.arch-scope [data-scope]')).toHaveText(['Мои', 'Команда', 'Все']);
    await expect(ov.locator('.arch-item').first()).toBeVisible();

    await ov.locator('#arch-search').fill('Архив-тест');
    await expect(ov.locator('.arch-item')).toHaveCount(1);
    await ov.locator('.arch-item').click();
    await expect(ov.locator('.arch-detail-query')).toContainText('Архив-тест');
    await expect(ov.locator('.arch-art-tab').first()).toHaveAttribute('aria-selected', 'true');
    await expect(ov.locator('#arch-art-view')).toContainText('Задача, как её видит модель');
    await ov.locator('.arch-art-tab', { hasText: 'OpenAPI' }).click();
    await expect(ov.locator('#arch-art-view pre')).toContainText('openapi: 3.0.3');
    const [md] = await Promise.all([page.waitForEvent('download'), ov.getByRole('button', { name: '📦 Пакет .md' }).click()]);
    expect((await downloadText(md)).toString('utf8')).toContain('Архив-тест');

    // Удаление
    await ov.locator('#arch-search').fill('Архив-удаление');
    const item = ov.locator('.arch-item', { hasText: 'Архив-удаление' });
    await item.locator('[data-a="del"]').click();
    expireStepup(ADMIN.email); // удаление требует подтверждения
    await page.locator('.m-card', { hasText: 'Удалить прогон?' }).getByRole('button', { name: 'Удалить' }).click();
    await confirmWithPassword(page, ADMIN.password);
    await expect(page.locator('.toast', { hasText: 'Прогон удалён.' })).toBeVisible();
    await expect(item).toHaveCount(0);
    expect((await admin.get(`/api/runs/${toDelete.id}`, { expectOk: false })).status).toBe(404);

    // Открыть в студии
    await ov.locator('#arch-search').fill('Архив-тест');
    await ov.locator('.arch-item').click();
    await ov.getByRole('button', { name: '↩ Открыть в студии' }).click();
    await expect(ov).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`#run=${doneRun.id}$`));
    await expect(page.locator('.pkg-title', { hasText: 'Финальный пакет' })).toBeVisible();
    // Escape закрывает архив
    await page.locator('.hbtn[data-action="archive"]').click();
    await expect(page.locator('.arch-overlay')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.arch-overlay')).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test('профиль: данные и бюджет, смена пароля (ошибки и успех), Telegram без бота, выход на всех устройствах', async ({ page, browser, playwright }) => {
    const errors = watchConsole(page, { allow: [/\/api\/me\//] });
    const user = await createUser(playwright, admin, { prefix: 'profile', name: 'Профиль Тестовый' });
    // Вторая сессия того же пользователя
    const ctxB = await newContextWithIp(browser);
    const pB = await ctxB.newPage();
    await loginInPage(pB, user, '#studio', { fresh: true }); // своя сессия «второго устройства»

    await loginInPage(page, user, '#profile');
    await expect(page.locator('.pf-name')).toHaveText('Профиль Тестовый');
    await expect(page.locator('.pf-head .u-mail')).toHaveText(user.email);
    await expect(page.locator('.pf-head .flag')).toHaveText('Участник');
    await expect(page.locator('.pf-bh b')).toHaveText(/^\$\d+\.\d{2} из \$\d+\.\d{2}$/);
    await expect(page.getByText('Passkey ещё не добавлен')).toBeVisible();
    await expect(page.locator('.pill', { hasText: 'не привязан' })).toBeVisible();

    // Telegram-бот не настроен в e2e: понятная ошибка, кнопка снова доступна
    await page.getByRole('button', { name: 'Привязать Telegram' }).click();
    await expect(page.locator('.toast.error')).toContainText('Telegram-бот не настроен на сервере');
    await expect(page.getByRole('button', { name: 'Привязать Telegram' })).toBeEnabled();

    // Смена пароля
    const pw = page.locator('#pw-form');
    const NEW = 'Changed-E2E-Passw0rd';
    await pw.locator('input[name=current]').fill('Wrong-Current-Pass1');
    await pw.locator('input[name=next]').fill(NEW);
    await pw.locator('input[name=next2]').fill(NEW);
    await pw.getByRole('button', { name: 'Сменить пароль' }).click();
    await expect(pw.locator('.form-err')).toHaveText('Текущий пароль неверен');
    await pw.locator('input[name=current]').fill(MEMBER_PASSWORD);
    await pw.locator('input[name=next]').fill('short');
    await pw.locator('input[name=next2]').fill('short');
    await pw.getByRole('button', { name: 'Сменить пароль' }).click();
    await expect(pw.locator('.form-err')).toHaveText('Новый пароль должен быть не короче 12 символов.');
    await pw.locator('input[name=next]').fill(NEW);
    await pw.locator('input[name=next2]').fill(NEW + '!');
    await pw.getByRole('button', { name: 'Сменить пароль' }).click();
    await expect(pw.locator('.form-err')).toHaveText('Пароли не совпадают.');
    await pw.locator('input[name=next2]').fill(NEW);
    await pw.getByRole('button', { name: 'Сменить пароль' }).click();
    await expect(page.locator('.toast', { hasText: 'Пароль изменён.' })).toBeVisible();
    await expect(pw.locator('input[name=current]')).toHaveValue('');
    // Другие сессии закрыты, эта — работает
    await pB.locator('.hbtn[data-action="profile"]').click();
    await expect(pB.getByRole('heading', { name: 'Вход в студию' })).toBeVisible();
    const old = await apiLogin(playwright, user).catch((e) => e);
    expect(String(old)).toContain('401');

    // Новый пароль работает; выйти на всех устройствах
    await loginInPage(pB, { email: user.email, password: NEW }, '#studio', { fresh: true });
    await page.getByRole('button', { name: 'Выйти на всех устройствах' }).click();
    await page.locator('.m-card', { hasText: 'Выйти на всех устройствах?' }).getByRole('button', { name: 'Выйти везде' }).click();
    await expect(page.getByRole('heading', { name: 'Вход в студию' })).toBeVisible();
    await pB.locator('.hbtn[data-action="archive"]').click();
    await expect(pB.getByRole('heading', { name: 'Вход в студию' })).toBeVisible();
    await expect(pB.locator('.arch-overlay')).toHaveCount(0);
    await ctxB.close();
    expect(errors).toEqual([]);
  });
});

test.describe('Недоступный сервер', () => {
  test('при старте нет связи с сервером: понятный экран и «Повторить»', async ({ page }) => {
    const errors = watchConsole(page, { allow: [/\/api\/auth\/state/] });
    await page.route('**/api/auth/state', (r) => r.abort('connectionrefused'));
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Сервер недоступен' })).toBeVisible();
    await expect(page.locator('.auth-p')).toHaveText('Нет связи с сервером. Проверьте подключение и повторите.');
    await page.unroute('**/api/auth/state');
    await page.getByRole('button', { name: 'Повторить' }).click();
    await expect(page.getByRole('heading', { name: /Вход в студию|Первичная настройка/ })).toBeVisible();
    expect(errors).toEqual([]);
  });
});

test.describe('SSE: восстановление прогона', () => {
  test('перезагрузка страницы посреди прогона: история восстанавливается, прогон продолжается в UI', async ({ page }) => {
    test.setTimeout(120_000);
    const errors = watchConsole(page, { allow: [/\/approve$/] });
    await loginInPage(page, ADMIN);
    const { run } = await sendTask(page, longTask('SSE: перезагрузка посреди прогона'));
    await approvePlanUi(page, ADMIN);
    // Дождаться первого принятого шага, пока остальные ещё в работе
    await expect(page.locator('.pipe .pnode.done').first()).toBeVisible({ timeout: 60_000 });
    const before = await (await page.request.get(`/api/runs/${run.id}`)).json();
    expect(before.run.status).toBe('running');
    const notYet = before.steps.filter((s) => s.status !== 'accepted').map((s) => s.id);
    expect(notYet.length).toBeGreaterThan(0);

    await page.reload();
    // История: задача, план (утверждён), принятые шаги с выводом — из повтора событий
    await expect(page.locator('.msg.me').first()).toContainText('SSE: перезагрузка посреди прогона');
    await expect(page.locator('.plan-card .plan-state')).toHaveText('План утверждён.');
    await expect(page.locator('.step-msg', { hasText: 'Задача, как её видит модель' }).first()).toBeVisible();
    await expect(page.locator('.pipe .pnode.done').first()).toBeVisible();
    // Продолжение вживую
    await waitRunDoneUi(page, 90_000);
    const after = await (await page.request.get(`/api/runs/${run.id}`)).json();
    expect(after.run.status).toBe('done');
    for (const id of notYet) expect(after.steps.find((s) => s.id === id).status).toBe('accepted');
    await expect(page.locator('.pipe .pnode.done')).toHaveCount(after.steps.length);
    // Без дублей: по одному сообщению на шаг и один итог
    await expect(page.locator('.step-msg')).toHaveCount(after.steps.length);
    await expect(page.locator('.pkg-title')).toHaveCount(1);
    await expect(page.locator('.plan-card')).toHaveCount(1);
    expect(errors).toEqual([]);
  });

  test('обрыв сети посреди прогона: индикатор переподключения, догрузка с Last-Event-ID без дублей', async ({ page, playwright }) => {
    test.setTimeout(120_000);
    // Офлайн-эмуляция Chrome не рвёт уже открытый поток SSE, поэтому между страницей и сервером ставим
    // TCP-прокси и обрываем его соединения — как при сбое сети/балансировщика. Cookie для localhost
    // не зависят от порта, поэтому сессия работает и через прокси.
    const sockets = new Set();
    const proxy = net.createServer((client) => {
      const up = net.connect(3210, '127.0.0.1');
      sockets.add(client); sockets.add(up);
      const drop = () => { client.destroy(); up.destroy(); sockets.delete(client); sockets.delete(up); };
      client.on('error', drop); up.on('error', drop); client.on('close', drop); up.on('close', drop);
      client.pipe(up); up.pipe(client);
    });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    const origin = `http://localhost:${proxy.address().port}`;
    try {
      const errors = watchConsole(page, { allow: [/\/events$/] });
      const admin = await adminApi(playwright);
      const run = await createRunApi(admin, longTask('SSE: обрыв сети посреди прогона'));
      await waitRunStatus(admin, run.id, 'awaiting_approval');
      await loginInPage(page, ADMIN, `#run=${run.id}`, { origin });
      await expect(page.locator('.plan-card.active')).toBeVisible();
      await approveApi(admin, run.id);
      await expect(page.locator('.pipe .pnode.run').first()).toBeVisible({ timeout: 30_000 });

      // Last-Event-ID добавляет сетевой стек браузера — он виден только в allHeaders()/headerValue()
      const reconnect = page.waitForRequest(async (r) => r.url().endsWith(`/api/runs/${run.id}/events`) && !!(await r.headerValue('last-event-id')), { timeout: 30_000 });
      for (const s of sockets) s.destroy();
      await expect(page.locator('#topbar .conn')).toHaveText('⟳ переподключение…', { timeout: 10_000 });
      const req = await reconnect;
      expect(Number(await req.headerValue('last-event-id'))).toBeGreaterThan(0);
      await expect(page.locator('#topbar .conn')).toHaveCount(0, { timeout: 15_000 });

      await waitRunDoneUi(page, 90_000);
      const d = await getRun(admin, run.id);
      expect(d.run.status).toBe('done');
      await expect(page.locator('.step-msg')).toHaveCount(d.steps.length);
      await expect(page.locator('.pkg-title')).toHaveCount(1);
      await expect(page.locator('.pipe .pnode.done')).toHaveCount(d.steps.length);
      await admin.dispose();
      expect(errors).toEqual([]);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise((r) => proxy.close(r));
    }
  });
});
