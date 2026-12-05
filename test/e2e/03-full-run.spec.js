'use strict';
// 3. Полный прогон в UI: задача с телефоном, картой, email и ПИНФЛ → маскирование до отправки →
// план → утверждение (step-up паролем) → все шаги приняты → артефакты, просмотр, .md, .zip, копирование.
// Проверка маскирования: тело POST /api/runs, «взгляд модели» (эхо задачи мок-сервером в выводе шагов,
// пришедшее через SSE), хранимые сервером артефакты (bundle). Показ исходных значений в UI после
// локального снятия масок разрешён.
const {
  test, expect, ADMIN, SENSITIVE, SENSITIVE_TASK, ensureAdmin, adminApi, sessionFor, poolUser, createRunApi, approveApi,
  waitRunStatus, loginInPage, watchConsole, sendTask, planCard, approvePlanUi, waitRunDoneUi, sseReplay, expectNoSensitive,
  readZip, downloadText,
} = require('./helpers');

test.describe('Полный прогон', () => {
  test.beforeAll(async ({ playwright }) => { await ensureAdmin(playwright); });

  test('маскирование, план, утверждение паролем, все шаги приняты, артефакты, пакет .md и .zip', async ({ page }) => {
    test.setTimeout(120_000);
    const errors = watchConsole(page, { allow: [/\/approve$/] });
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await loginInPage(page, ADMIN);

    // Предпросмотр маскирования до отправки
    await page.locator('#dock-input').fill(SENSITIVE_TASK);
    const preview = page.locator('#mask-preview');
    await expect(preview).toContainText('Будет замаскировано: 1 номер карты, 1 ПИНФЛ, 1 телефон, 1 адрес e-mail');
    await preview.locator('summary').click();
    await expect(preview.locator('.mk-k')).toHaveText(['→ [EMAIL-1]', '→ [КАРТА-1]', '→ [ПИНФЛ-1]', '→ [ТЕЛЕФОН-1]']);

    // Тело запроса: только токены
    const { body, raw, run } = await sendTask(page, SENSITIVE_TASK);
    expectNoSensitive(raw, 'тело POST /api/runs');
    for (const tok of ['[КАРТА-1]', '[ТЕЛЕФОН-1]', '[EMAIL-1]', '[ПИНФЛ-1]']) expect(body.task).toContain(tok);
    expect(body).toMatchObject({ mode: 'auto', depth: 'standard', visibility: 'private' });

    // Таблица масок — только локально, под mask:<runId>; временный ключ убран
    const ls = await page.evaluate((id) => ({ st: localStorage.getItem('mask:' + id), pending: localStorage.getItem('mask:pending') }), run.id);
    expect(ls.pending).toBeNull();
    expect(ls.st).toContain(SENSITIVE.card);
    // В чате — исходный текст (снятие масок на устройстве) и сводка
    const userMsg = page.locator('.msg.me').first();
    await expect(userMsg).toContainText(SENSITIVE.card);
    await expect(userMsg.locator('.mask-chip summary')).toContainText('Замаскировано: 1 номер карты, 1 ПИНФЛ, 1 телефон, 1 адрес e-mail');

    // План → утверждение паролем → готово
    await approvePlanUi(page, ADMIN);
    await waitRunDoneUi(page);

    const detail = await (await page.request.get(`/api/runs/${run.id}`)).json();
    expect(detail.run.status).toBe('done');
    expect(detail.steps.length).toBeGreaterThanOrEqual(5);
    expect(detail.steps.every((s) => s.status === 'accepted')).toBeTruthy();
    await expect(page.locator('.pipe .pnode')).toHaveCount(detail.steps.length);
    await expect(page.locator('.pipe .pnode.done')).toHaveCount(detail.steps.length);
    await expect(page.locator('.pipe .pnode.error')).toHaveCount(0);
    expectNoSensitive(JSON.stringify(detail), 'GET /api/runs/:id');

    // Список артефактов в правой панели
    const arts = detail.artifacts;
    expect(arts.some((a) => a.kind === 'html')).toBeTruthy();
    expect(arts.some((a) => a.kind === 'yaml')).toBeTruthy();
    expect(arts.some((a) => a.key === 'summary')).toBeTruthy();
    await expect(page.locator('.rail-arts .art')).toHaveCount(arts.length);
    await expect(page.locator('.hbtn.go[data-action="bundle-md"]')).toBeEnabled();

    // «Взгляд модели» через SSE: эхо задачи в выводе шагов — только токены
    const sse = await sseReplay(page, run.id);
    expectNoSensitive(sse.raw, 'SSE /api/runs/:id/events');
    const outputs = sse.events.filter((e) => e.type === 'step.output');
    expect(outputs.length).toBe(detail.steps.length);
    for (const o of outputs) {
      expect(o.data.text).toContain('Задача, как её видит модель:');
      expect(o.data.text).toContain('[КАРТА-1]');
      expect(o.data.text).toContain('[ТЕЛЕФОН-1]');
      expect(o.data.text).toContain('[EMAIL-1]');
      expect(o.data.text).toContain('[ПИНФЛ-1]');
    }
    const types = new Set(sse.events.map((e) => e.type));
    for (const t of ['run.status', 'plan.ready', 'step.status', 'step.review', 'artifact', 'cost', 'run.done', 'sync']) expect(types.has(t), t).toBeTruthy();
    // Хранимые сервером артефакты
    const bundle = await (await page.request.get(`/api/runs/${run.id}/bundle`)).text();
    expectNoSensitive(bundle, 'GET /api/runs/:id/bundle');

    // Просмотр артефакта: исходные значения на устройстве, переключатель «Показать замаскированное»
    await page.locator('.rail-arts .art', { hasText: 'Требования' }).first().click();
    const modal = page.locator('.m-card.art-modal');
    await expect(modal.locator('.art-md')).toContainText(SENSITIVE.card);
    await modal.getByText('Показать замаскированное').click();
    await expect(modal.locator('.art-md .mask-tok', { hasText: '[КАРТА-1]' }).first()).toBeVisible();
    await expect(modal.locator('.art-md')).not.toContainText(SENSITIVE.card);
    await modal.getByText('Показать замаскированное').click();
    await expect(modal.locator('.art-md')).toContainText(SENSITIVE.card);
    const [single] = await Promise.all([page.waitForEvent('download'), modal.getByRole('button', { name: '⬇ .md' }).click()]);
    expect(single.suggestedFilename()).toBe('Требования.md');
    expect((await downloadText(single)).toString('utf8')).toContain(SENSITIVE.card);
    await modal.getByRole('button', { name: 'Закрыть' }).click();
    await expect(modal).toHaveCount(0);

    // HTML-прототип: изолированный iframe /proto/<id>, скрипт внутри выполнился
    await page.locator('.rail-arts .art', { hasText: 'Прототип —' }).first().click();
    const proto = page.locator('.m-card.art-modal iframe');
    await expect(proto).toHaveAttribute('sandbox', 'allow-scripts allow-forms');
    await expect(proto).toHaveAttribute('src', /^\/proto\//);
    const frame = page.frameLocator('.m-card.art-modal iframe');
    await expect(frame.locator('h1')).toHaveText('Прототип');
    await expect(frame.locator('body')).toContainText('ok');
    await page.keyboard.press('Escape');
    await expect(page.locator('.m-card.art-modal')).toHaveCount(0);

    // Пакет .md
    const done = page.locator('.pkg-actions');
    const [md] = await Promise.all([page.waitForEvent('download'), done.getByRole('button', { name: '⬇ Пакет .md' }).click()]);
    expect(md.suggestedFilename()).toMatch(new RegExp(`^AgentStudio_\\d{4}-\\d{2}-\\d{2}_${run.id.slice(0, 8)}_пакет\\.md$`));
    const mdText = (await downloadText(md)).toString('utf8');
    expect(mdText).toContain('## Задача');
    expect(mdText).toContain(SENSITIVE.card); // маски сняты локально — так и задумано
    for (const a of arts) expect(mdText).toContain(`## ${a.name}`);

    // Файлы .zip
    const [zip] = await Promise.all([page.waitForEvent('download'), done.getByRole('button', { name: '⬇ Файлы .zip' }).click()]);
    expect(zip.suggestedFilename()).toMatch(/_пакет\.zip$/);
    const entries = readZip(await downloadText(zip));
    expect(entries.length).toBe(arts.length + 1);
    expect(entries[0].name).toBe('00_Пакет.md');
    expect(entries[0].text).toBe(mdText);
    expect(entries.some((e) => /\.html$/.test(e.name) && e.text.includes('<h1>Прототип</h1>'))).toBeTruthy();
    expect(entries.some((e) => /\.yaml$/.test(e.name) && e.text.includes('openapi: 3.0.3'))).toBeTruthy();
    for (const e of entries) expectNoSensitive(e.name, 'имя файла в .zip');

    // Копирование пакета в буфер обмена
    await done.getByRole('button', { name: '📋 Копировать' }).click();
    await expect(page.locator('.toast', { hasText: 'Пакет скопирован в буфер обмена.' })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(mdText);
    expect(errors).toEqual([]);
  });
});

test.describe('Маскирование: граничные случаи', () => {
  let admin;
  test.beforeAll(async ({ playwright }) => { admin = await adminApi(playwright); });
  test.afterAll(async () => { await admin.dispose(); });

  test('таблица масок одного пользователя не раскрывает данные другому на том же устройстве', async ({ page, playwright }) => {
    const errors = watchConsole(page);
    const a = await poolUser(playwright, admin, 'm1');
    const b = await poolUser(playwright, admin, 'm2');
    await loginInPage(page, a);
    await page.locator('.seg-btn[data-opt="Видимость"][data-v="team"]').click();
    const { run, body } = await sendTask(page, SENSITIVE_TASK);
    expect(body.visibility).toBe('team');
    await expect(planCard(page)).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('.msg.me').first()).toContainText(SENSITIVE.card);
    expect(await page.evaluate((id) => localStorage.getItem('mask:' + id), run.id)).toContain(SENSITIVE.card);
    await page.locator('.hbtn[data-action="profile"]').click();
    await page.getByRole('button', { name: 'Выйти', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Вход в студию' })).toBeVisible();
    // При выходе таблицы масок удаляются с устройства (исправлено в public/js/app.js + masking.js)
    expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('mask:')))).toEqual([]);

    // Другой участник в том же браузере открывает командный прогон: только токены
    await loginInPage(page, b, `#run=${run.id}`);
    const msg = page.locator('.msg.me').first();
    await expect(msg).toContainText('[КАРТА-1]');
    await expect(msg).not.toContainText(SENSITIVE.card);
    await expect(msg.locator('.mask-chip')).toHaveCount(0);
    await expect(page.locator('[data-action="masked"]')).toHaveCount(0);
    expectNoSensitive(await page.locator('#studio').innerText(), 'экран студии участника B');

    // Даже если таблица осталась (например, записана до выхода другим способом), чужая не применяется
    await page.evaluate(([id, card]) => localStorage.setItem('mask:' + id,
      JSON.stringify({ v: 1, map: { '[КАРТА-1]': card }, rev: {}, counters: { 'КАРТА': 1 }, owner: 'someone-else', ts: Date.now() })), [run.id, SENSITIVE.card]);
    await page.reload();
    await expect(page.locator('.msg.me').first()).toContainText('[КАРТА-1]');
    await expect(page.locator('.msg.me').first()).not.toContainText(SENSITIVE.card);
    expect(errors).toEqual([]);
  });

  test('таблица масок старше 14 дней не применяется и удаляется', async ({ page }) => {
    const errors = watchConsole(page);
    await loginInPage(page, ADMIN);
    const { run } = await sendTask(page, `TTL масок: перевод с карты ${SENSITIVE.card}`);
    await expect(page.locator('.msg.me').first()).toContainText(SENSITIVE.card);
    const st = JSON.parse(await page.evaluate((id) => localStorage.getItem('mask:' + id), run.id));
    expect(st.ts).toBeGreaterThan(Date.now() - 60_000);
    // «Прошло 15 дней»
    await page.evaluate(([id, old]) => localStorage.setItem('mask:' + id, old), [run.id, JSON.stringify({ ...st, ts: Date.now() - 15 * 24 * 3600 * 1000 })]);
    await page.reload();
    await expect(page.locator('.msg.me').first()).toContainText('[КАРТА-1]');
    await expect(page.locator('.msg.me').first()).not.toContainText(SENSITIVE.card);
    expect(await page.evaluate((id) => localStorage.getItem('mask:' + id), run.id)).toBeNull();
    expect(errors).toEqual([]);
  });

  test('администратор меняет план чужого прогона без своей таблицы масок: новые значения не получают занятые номера', async ({ page, playwright }) => {
    const errors = watchConsole(page);
    const owner = await poolUser(playwright, admin, 'm1');
    const ownerApi = await sessionFor(playwright, owner);
    // Так задачу отправляет клиент владельца: значения уже заменены токенами
    const run = await createRunApi(ownerApi, 'Перевод с карты [КАРТА-1] на телефон [ТЕЛЕФОН-1], уведомление на [EMAIL-1]');
    await waitRunStatus(ownerApi, run.id, 'awaiting_approval');
    await loginInPage(page, ADMIN, `#run=${run.id}`);
    await planCard(page).getByRole('button', { name: 'Попросить изменить' }).click();
    await page.locator('.plan-fb textarea').fill('Добавь вторую карту 4111 1111 1111 1111 и резервный телефон +998 91 765 43 21');
    const [req] = await Promise.all([
      page.waitForRequest((r) => r.method() === 'POST' && /\/replan$/.test(r.url())),
      page.locator('.plan-fb').getByRole('button', { name: 'Отправить JARVIS' }).click(),
    ]);
    const fb = req.postDataJSON().feedback;
    expect(fb).not.toContain('4111 1111 1111 1111');
    expect(fb).not.toContain('765 43 21');
    expect(fb).toContain('[КАРТА-2]');
    expect(fb).toContain('[ТЕЛЕФОН-2]');
    expect(fb).not.toContain('[КАРТА-1]');
    expect(fb).not.toContain('[ТЕЛЕФОН-1]');
    await ownerApi.dispose();
    expect(errors).toEqual([]);
  });

  test('второй слой: сервер маскирует данные, пришедшие в открытом виде (API-клиент); токены -S подсвечиваются', async ({ page }) => {
    const errors = watchConsole(page);
    // API-клиент «забыл» замаскировать задачу
    const run = await createRunApi(admin, SENSITIVE_TASK, { depth: 'quick' });
    await waitRunStatus(admin, run.id, 'awaiting_approval');
    await approveApi(admin, run.id);
    const d = await waitRunStatus(admin, run.id, 'done');

    await page.addInitScript(() => localStorage.setItem('studio:showMasked', '1'));
    await loginInPage(page, ADMIN, `#run=${run.id}`);
    const sse = await sseReplay(page, run.id);
    const outputs = sse.events.filter((e) => e.type === 'step.output');
    expect(outputs).toHaveLength(d.steps.length);
    for (const o of outputs) {
      expectNoSensitive(o.data.text, 'вывод шага (взгляд модели)');
      expect(o.data.text).toContain('[КАРТА-S1]');
      expect(o.data.text).toContain('[ТЕЛЕФОН-S1]');
    }
    const plan = sse.events.find((e) => e.type === 'plan.ready');
    expectNoSensitive(JSON.stringify(plan.data), 'план от модели');
    // Где именно сработал второй слой (при создании прогона или перед вызовом модели) — не важно:
    // модель и хранимые сервером артефакты видят только токены.
    const bundle = await (await page.request.get(`/api/runs/${run.id}/bundle`)).json();
    for (const a of bundle.artifacts) expectNoSensitive(a.content, `артефакт «${a.name}»`);
    // Режим «Показать замаскированное»: серверные токены тоже подсвечены
    await expect(page.locator('.step-msg .mask-tok', { hasText: '[КАРТА-S1]' }).first()).toBeVisible();
    expect(errors).toEqual([]);
  });
});
