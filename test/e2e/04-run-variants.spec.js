'use strict';
// 4. Варианты прогона: убрать шаг до утверждения, отклонить план (и пересобрать), изменить план по отзыву
// (отзыв маскируется), остановить идущий прогон, перезапустить шаг (заметка маскируется).
const {
  test, expect, ADMIN, SENSITIVE, serverBug, longTask, ensureAdmin, adminApi, createUser, loginInPage, watchConsole, sendTask,
  planCard, approvePlanUi, waitRunDoneUi, sseReplay, expectNoSensitive, getRun, waitRunStatus, createRunApi, approveApi,
  confirmWithPassword, expireStepup, gate,
} = require('./helpers');

const ALLOW = [/\/approve$/];

async function csrfOf(page) {
  return (await (await page.request.get('/api/auth/state')).json()).csrf;
}

test.describe('Варианты прогона', () => {
  test.beforeAll(async ({ playwright }) => { await ensureAdmin(playwright); });

  test('убрать шаг до утверждения: шаг не выполняется, оценка уточняется', async ({ page }) => {
    const errors = watchConsole(page, { allow: ALLOW });
    await loginInPage(page, ADMIN);
    const { run } = await sendTask(page, 'Вариант: убрать шаг — блокировка карты в приложении');
    const card = planCard(page);
    await expect(card).toBeVisible({ timeout: 30_000 });
    const plan = (await (await page.request.get(`/api/runs/${run.id}`)).json()).run.plan;
    const n = plan.steps.length;
    const doc = plan.steps.find((s) => s.agent === 'doc');
    expect(doc, 'в мок-плане есть шаг документоведа').toBeTruthy();

    const row = card.locator('.plan-step', { hasText: doc.title });
    await row.getByRole('button', { name: '✕ Убрать шаг' }).click();
    await expect(row).toHaveClass(/removed/);
    await expect(row.getByRole('button', { name: '↺ Вернуть шаг' })).toHaveAttribute('aria-pressed', 'true');
    await expect(card.locator('.plan-est')).toContainText(`${n - 1} шаг`);
    await expect(card.locator('.plan-est')).toContainText('без 1');
    await expect(page.locator('.pipe .pnode.plan.skip')).toHaveCount(1);
    // Вернуть и снова убрать
    await row.getByRole('button', { name: '↺ Вернуть шаг' }).click();
    await expect(row).not.toHaveClass(/removed/);
    await expect(page.locator('.pipe .pnode.plan.skip')).toHaveCount(0);
    await row.getByRole('button', { name: '✕ Убрать шаг' }).click();

    const req = await approvePlanUi(page, ADMIN);
    expect(req.postDataJSON()).toMatchObject({ removeSteps: [doc.id], via: 'web' });
    await waitRunDoneUi(page);
    const d = await (await page.request.get(`/api/runs/${run.id}`)).json();
    expect(d.steps).toHaveLength(n - 1);
    expect(d.steps.some((s) => s.agent === 'doc')).toBeFalsy();
    expect(d.steps.every((s) => s.status === 'accepted')).toBeTruthy();
    expect(d.run.plan.steps.map((s) => s.id)).not.toContain(doc.id);
    await expect(page.locator('.pipe .pnode')).toHaveCount(n - 1);
    expect(errors).toEqual([]);
  });

  test('отклонить план, затем попросить JARVIS пересобрать его', async ({ page }) => {
    const errors = watchConsole(page, { allow: [...ALLOW, /\/approve$/] });
    await loginInPage(page, ADMIN);
    const { run } = await sendTask(page, 'Вариант: отклонить план — открытие вклада');
    await expect(planCard(page)).toBeVisible({ timeout: 30_000 });
    await planCard(page).getByRole('button', { name: 'Отклонить' }).click();
    const dlg = page.locator('.m-card', { hasText: 'Отклонить план?' });
    await expect(dlg).toBeVisible();
    await dlg.getByRole('button', { name: 'Отклонить' }).click();

    await expect(page.locator('.notice.warn', { hasText: 'План отклонён.' })).toBeVisible();
    await expect(page.locator('.plan-card .plan-state', { hasText: 'План отклонён.' })).toBeVisible();
    await expect(page.locator('.plan-card.active')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Утвердить и запустить' })).toHaveCount(0);
    await expect(page.locator('.tb-s')).toContainText('Отклонён');
    expect((await getRunViaPage(page, run.id)).run.status).toBe('rejected');
    // Утвердить отклонённый план нельзя
    const csrf = await csrfOf(page);
    const late = await page.request.post(`/api/runs/${run.id}/approve`, { headers: { 'X-CSRF-Token': csrf }, data: { via: 'web', password: ADMIN.password } });
    expect(late.status()).toBe(409);

    // Уведомление предлагает попросить JARVIS изменить план — кнопка есть (исправлено в public/js/views/run.js)
    await page.locator('.plan-card').getByRole('button', { name: 'Попросить изменить' }).click();
    await page.locator('.plan-fb textarea').fill('Добавь шаг ревью кода и убери прототип');
    const replan = page.waitForResponse((r) => /\/replan$/.test(r.url()));
    await page.locator('.plan-fb').getByRole('button', { name: 'Отправить JARVIS' }).click();
    expect((await replan).status()).toBe(200);
    await expect(planCard(page)).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('.plan-card.inactive .plan-state')).toHaveText('План заменён новой версией.');
    expect((await getRunViaPage(page, run.id)).run.status).toBe('awaiting_approval');
    expect(errors).toEqual([]);
  });

  test('изменить план по отзыву: отзыв маскируется, прежний план помечен заменённым', async ({ page }) => {
    const errors = watchConsole(page, { allow: ALLOW });
    await loginInPage(page, ADMIN);
    const { run } = await sendTask(page, `Вариант: изменить план — перевод с карты ${SENSITIVE.card}`);
    await expect(planCard(page)).toBeVisible({ timeout: 30_000 });
    await planCard(page).getByRole('button', { name: 'Попросить изменить' }).click();
    const fbText = `Добавь проверку телефона ${SENSITIVE.phone} и карты ${SENSITIVE.card}, ответ на ${SENSITIVE.email}, ПИНФЛ ${SENSITIVE.pinfl}`;
    await page.locator('.plan-fb textarea').fill(fbText);
    const [req] = await Promise.all([
      page.waitForRequest((r) => r.method() === 'POST' && /\/replan$/.test(r.url())),
      page.locator('.plan-fb').getByRole('button', { name: 'Отправить JARVIS' }).click(),
    ]);
    expectNoSensitive(req.postData(), 'тело POST /replan');
    const fb = req.postDataJSON().feedback;
    expect(fb).toContain('[КАРТА-1]'); // та же карта, что в задаче, — тот же токен
    expect(fb).toContain('[ТЕЛЕФОН-1]');
    expect(fb).toContain('[EMAIL-1]');
    expect(fb).toContain('[ПИНФЛ-1]');

    // Отзыв в чате — с исходными значениями (на этом устройстве)
    await expect(page.locator('.msg.me').last()).toContainText(SENSITIVE.phone);
    // Новый план; прежний помечен
    await expect(page.locator('.plan-card')).toHaveCount(2, { timeout: 30_000 });
    await expect(planCard(page)).toHaveCount(1);
    await expect(page.locator('.plan-card.inactive .plan-state')).toHaveText('План заменён новой версией.');
    // Таблица масок прогона пополнилась локально
    const st = await page.evaluate((id) => localStorage.getItem('mask:' + id), run.id);
    expect(st).toContain(SENSITIVE.phone);
    // Сервер и SSE — без исходных значений
    const sse = await sseReplay(page, run.id);
    expectNoSensitive(sse.raw, 'SSE после replan');
    expect(sse.events.filter((e) => e.type === 'plan.ready')).toHaveLength(2);
    expectNoSensitive(JSON.stringify(await getRunViaPage(page, run.id)), 'GET /api/runs/:id после replan');
    expect(errors).toEqual([]);
  });

  test('остановить идущий прогон', async ({ page }) => {
    test.setTimeout(120_000);
    const errors = watchConsole(page, { allow: ALLOW });
    await loginInPage(page, ADMIN);
    const { run } = await sendTask(page, longTask('Вариант: остановка прогона'));
    await approvePlanUi(page, ADMIN);
    await expect(page.locator('.pipe .pnode.run').first()).toBeVisible({ timeout: 30_000 });
    const stop = page.locator('.hbtn.stop');
    await expect(stop).toHaveText('⏹ Остановить');
    await stop.click();
    const dlg = page.locator('.m-card', { hasText: 'Остановить прогон?' });
    await dlg.getByRole('button', { name: 'Остановить' }).click();

    await expect(page.locator('.notice.warn', { hasText: 'Прогон остановлен.' })).toBeVisible();
    await expect(stop).toHaveCount(0);
    await expect(page.locator('.tb-s')).toContainText('Остановлен');
    const d = await getRunViaPage(page, run.id);
    expect(d.run.status).toBe('stopped');
    expect(d.run.error).toBe('Остановлен пользователем');
    expect(d.steps.filter((s) => ['running', 'review', 'rework'].includes(s.status))).toEqual([]);
    expect(d.steps.some((s) => s.status === 'pending')).toBeTruthy();
    // Повторная остановка — конфликт
    const again = await page.request.post(`/api/runs/${run.id}/stop`, { headers: { 'X-CSRF-Token': await csrfOf(page) }, data: {} });
    expect(again.status()).toBe(409);
    expect(errors).toEqual([]);
  });

  test('перезапуск шага готового прогона с заметкой: заметка маскируется, шаг выполняется снова', async ({ page, playwright }) => {
    test.setTimeout(120_000);
    const admin = await adminApi(playwright);
    const run = await createRunApi(admin, 'Вариант: перезапуск шага — экран лимитов по карте');
    await waitRunStatus(admin, run.id, 'awaiting_approval');
    await approveApi(admin, run.id);
    await waitRunStatus(admin, run.id, 'done');

    const errors = watchConsole(page);
    await loginInPage(page, ADMIN, `#run=${run.id}`);
    await expect(page.locator('.pkg-title', { hasText: 'Финальный пакет' })).toHaveCount(1);
    const qaMsg = page.locator('.step-msg[data-agent="qa"]').last();
    await qaMsg.getByRole('button', { name: '↻ Перезапустить шаг' }).click();
    const dlg = page.locator('.m-card', { hasText: 'Перезапустить шаг' });
    await dlg.locator('textarea').fill(`Учти номер для SMS ${SENSITIVE.phone}`);
    const [req] = await Promise.all([
      page.waitForRequest((r) => r.method() === 'POST' && /\/rerun$/.test(r.url())),
      dlg.getByRole('button', { name: 'Перезапустить' }).click(),
    ]);
    expectNoSensitive(req.postData(), 'тело POST /rerun');
    expect(req.postDataJSON().note).toContain('[ТЕЛЕФОН-1]');
    await expect(page.locator('.toast', { hasText: 'Шаг поставлен на повтор.' })).toBeVisible();
    // Второй итог прогона
    await expect(page.locator('.pkg-title', { hasText: 'Финальный пакет' })).toHaveCount(2, { timeout: 60_000 });
    const d = await getRun(admin, run.id);
    expect(d.run.status).toBe('done');
    expect(d.steps.every((s) => s.status === 'accepted')).toBeTruthy();
    const qa = d.steps.find((s) => s.agent === 'qa');
    expect(d.artifacts.filter((a) => a.stepId === qa.id).map((a) => a.version)).toEqual(expect.arrayContaining([1, 2]));
    // Другие шаги не перезапускались
    const dev = d.steps.find((s) => s.agent === 'dev');
    expect(d.artifacts.filter((a) => a.stepId === dev.id).every((a) => a.version === 1)).toBeTruthy();
    await admin.dispose();
    expect(errors).toEqual([]);
  });

  test('после перезапуска шага итоговое резюме получает новую версию, а не второй v1', async ({ playwright }) => {
    // orchestrator.js:553-556 — finalize() всегда вставляет artifact key='summary' с version=1.
    serverBug(test, 'повторный finalize() создаёт второй «Итоговое резюме JARVIS» с той же version=1 (server/orchestrator.js:555)');
    const admin = await adminApi(playwright);
    const run = await createRunApi(admin, 'Вариант: версия резюме после перезапуска', { depth: 'quick' });
    await waitRunStatus(admin, run.id, 'awaiting_approval');
    await approveApi(admin, run.id);
    let d = await waitRunStatus(admin, run.id, 'done');
    const step = d.steps[d.steps.length - 1];
    await admin.post(`/api/runs/${run.id}/steps/${step.id}/rerun`, {});
    await expect.poll(async () => (await getRun(admin, run.id)).artifacts.filter((a) => a.key === 'summary').length, { timeout: 60_000 }).toBe(2);
    d = await waitRunStatus(admin, run.id, 'done');
    const versions = d.artifacts.filter((a) => a.key === 'summary').map((a) => a.version).sort();
    expect(versions).toEqual([1, 2]);
    await admin.dispose();
  });
});

test.describe('Режимы, ввод, видимость, бюджет', () => {
  test.beforeAll(async ({ playwright }) => { await ensureAdmin(playwright); });

  test('режим «Один агент»: план из одного шага утверждается сам, глубина «Быстро» без приёмки', async ({ page }) => {
    const errors = watchConsole(page);
    await loginInPage(page, ADMIN);
    await page.locator('.seg-btn[data-opt="Режим"][data-v="single"]').click();
    await page.locator('.sel-chip[data-id="sa"]').click();
    await expect(page.locator('.sel-chip[data-id="sa"]')).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('.sel-chip[aria-checked="true"]')).toHaveCount(1);
    await page.locator('.seg-btn[data-opt="Глубина"][data-v="quick"]').click();
    const { body, run } = await sendTask(page, 'Один агент: контракт API блокировки карты');
    expect(body).toMatchObject({ mode: 'single', agent: 'sa', depth: 'quick' });
    await waitRunDoneUi(page);
    await expect(page.getByRole('button', { name: 'Утвердить и запустить' })).toHaveCount(0);
    await expect(page.locator('.plan-card .plan-state')).toHaveText('План утверждён.');
    const d = await getRunViaPage(page, run.id);
    expect(d.run.approvedVia).toBe('auto');
    expect(d.steps.map((s) => s.agent)).toEqual(['sa']);
    expect(d.steps[0].review.summary).toContain('без проверки');
    await expect(page.locator('.pipe .pnode')).toHaveCount(1);
    expect(errors).toEqual([]);
  });

  test('режим «Выбрать агентов»: в плане только выбранные; без агентов — предупреждение', async ({ page }) => {
    const errors = watchConsole(page);
    await loginInPage(page, ADMIN);
    await page.locator('.seg-btn[data-opt="Режим"][data-v="manual"]').click();
    const chips = page.locator('.sel-chip');
    await expect(chips).toHaveCount(8);
    await expect(page.locator('.sel-chip[aria-checked="true"]')).toHaveCount(8);
    for (const id of ['ba', 'sa', 'arch', 'dev', 'ui', 'qa', 'cr', 'doc']) await page.locator(`.sel-chip[data-id="${id}"]`).click();
    await expect(page.locator('.sel-chip[aria-checked="true"]')).toHaveCount(0);
    await page.locator('#dock-input').fill('Ручной выбор: требования и тесты');
    await page.locator('#send-btn').click();
    await expect(page.locator('.toast', { hasText: 'Выберите хотя бы одного агента.' })).toBeVisible();
    await page.locator('.sel-chip[data-id="ba"]').click();
    await page.locator('.sel-chip[data-id="qa"]').click();
    const { body, run } = await sendTask(page, 'Ручной выбор: требования и тесты для экрана вклада');
    expect(body.mode).toBe('manual');
    expect(body.agents).toEqual(['ba', 'qa']);
    await expect(planCard(page)).toBeVisible({ timeout: 30_000 });
    const d = await getRunViaPage(page, run.id);
    expect(new Set(d.run.plan.steps.map((s) => s.agent))).toEqual(new Set(['ba', 'qa']));
    await expect(page.locator('.tb-s')).toContainText('выбранные агенты');
    // Кнопка «все» возвращает выбор
    await page.locator('.sel-toggle').click();
    await expect(page.locator('.sel-chip[aria-checked="true"]')).toHaveCount(8);
    expect(errors).toEqual([]);
  });

  test('ввод: Enter отправляет, Shift+Enter — перенос строки, слишком короткая задача не уходит', async ({ page }) => {
    const errors = watchConsole(page);
    await loginInPage(page, ADMIN);
    const ta = page.locator('#dock-input');
    let posted = 0;
    page.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/api/runs')) posted += 1; });
    await ta.fill('abc');
    await ta.press('Enter'); // клиентская проверка — запроса нет
    await expect(page.locator('.toast', { hasText: 'Опишите задачу подробнее (минимум 5 символов).' })).toBeVisible();
    expect(posted).toBe(0);
    await ta.fill('');
    await ta.type('Строка один');
    await ta.press('Shift+Enter');
    await ta.type('Строка два');
    await expect(ta).toHaveValue('Строка один\nСтрока два');
    await gate('runs');
    const [req] = await Promise.all([
      page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/api/runs')),
      ta.press('Enter'),
    ]);
    expect(req.postDataJSON().task).toBe('Строка один\nСтрока два');
    await expect(page).toHaveURL(/#run=/);
    await expect(ta).toHaveValue('');
    // Подсказки-примеры подставляют текст
    await page.locator('.hbtn[data-action="new"]').click();
    await page.locator('.sugg', { hasText: 'OTP авторизация' }).click();
    await expect(ta).toHaveValue('OTP авторизация');
    expect(errors).toEqual([]);
  });

  test('владелец переключает видимость прогона в правой панели', async ({ page }) => {
    const errors = watchConsole(page);
    await loginInPage(page, ADMIN);
    const { run } = await sendTask(page, 'Видимость: экран уведомлений');
    const vis = page.locator('[data-action="toggle-vis"]');
    await expect(vis).toHaveText('только я');
    await vis.click();
    await expect(page.locator('.toast', { hasText: 'Прогон виден команде.' })).toBeVisible();
    await expect(vis).toHaveText('команда');
    await expect(page.locator('.tb-s')).toContainText('видит команда');
    expect((await getRunViaPage(page, run.id)).run.visibility).toBe('team');
    await vis.click();
    await expect(page.locator('.toast', { hasText: 'Прогон виден только вам.' })).toBeVisible();
    expect((await getRunViaPage(page, run.id)).run.visibility).toBe('private');
    expect(errors).toEqual([]);
  });

  test('бюджет: оценка выше остатка — понятная ошибка; после увеличения бюджета план утверждается', async ({ page, playwright }) => {
    const errors = watchConsole(page, { allow: [/\/approve$/] });
    const admin = await adminApi(playwright);
    const user = await createUser(playwright, admin, { prefix: 'budget' });
    await admin.patch(`/api/admin/users/${user.id}`, { monthlyBudgetUsd: 0.3 }, { stepup: true });
    await loginInPage(page, user);
    const { run } = await sendTask(page, 'Бюджет: экран истории платежей');
    await expect(planCard(page)).toBeVisible({ timeout: 30_000 });
    const approve = page.waitForResponse((r) => /\/approve$/.test(r.url()) && r.status() !== 403);
    expireStepup(user.email);
    await planCard(page).getByRole('button', { name: 'Утвердить и запустить' }).click();
    await confirmWithPassword(page, user.password);
    expect((await approve).status()).toBe(402);
    const t = page.locator('.toast.error');
    await expect(t).toContainText('превышает остаток бюджета месяца');
    await expect(planCard(page).getByRole('button', { name: 'Утвердить и запустить' })).toBeEnabled();
    expect((await getRunViaPage(page, run.id)).run.status).toBe('awaiting_approval');

    await admin.patch(`/api/admin/users/${user.id}`, { monthlyBudgetUsd: 50 }, { stepup: true });
    await approvePlanUi(page, user);
    await waitRunDoneUi(page);
    // Бюджет 0 — прогон не создаётся
    await admin.patch(`/api/admin/users/${user.id}`, { monthlyBudgetUsd: 0 }, { stepup: true });
    await page.locator('.hbtn[data-action="new"]').click();
    await page.locator('#dock-input').fill('Бюджет исчерпан: новая задача');
    const created = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/runs'));
    await gate('runs');
    await page.locator('#send-btn').click();
    expect((await created).status()).toBe(402);
    await expect(page.locator('.toast.error', { hasText: 'Бюджет месяца исчерпан' })).toBeVisible();
    await expect(page).not.toHaveURL(/#run=/);
    await admin.dispose();
    expect(errors.filter((e) => !/\/api\/runs/.test(e))).toEqual([]);
  });
});

async function getRunViaPage(page, id) {
  return (await page.request.get(`/api/runs/${id}`)).json();
}
