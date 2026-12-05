'use strict';
// 5. Кабинет администратора: приглашение (step-up), копирование ссылки, принятие в новом контексте,
// вход участника; смена ролей; нельзя понизить/отключить последнего администратора; наблюдатель не
// создаёт прогоны; приватный прогон участника не виден другому (UI и API), командный — виден.
const {
  test, expect, ADMIN, MEMBER_PASSWORD, serverBug, adminApi, sessionFor, createInvite, createUser, poolUser, uniqueEmail,
  expireStepup, gate, loginInPage, uiLogin, newContextWithIp, watchConsole, confirmWithPassword, waitRunStatus,
  createRunApi, approveApi,
} = require('./helpers');

const STEPUP = [/\/api\/admin\//];

test.describe('Кабинет администратора', () => {
  let admin;
  test.beforeAll(async ({ playwright }) => { admin = await adminApi(playwright); });
  test.afterAll(async () => { await admin.dispose(); });

  test('приглашение: step-up паролем, ссылка показывается один раз и копируется; принятие и вход нового участника', async ({ page, browser }) => {
    const errors = watchConsole(page, { allow: STEPUP });
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await loginInPage(page, ADMIN, '#cabinet/invites');
    await expect(page.getByRole('heading', { name: 'Кабинет администратора' })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Приглашения' })).toHaveAttribute('aria-selected', 'true');

    const email = uniqueEmail('invitee');
    const form = page.locator('#inv-form');
    await form.locator('input[name=email]').fill('не-почта');
    await form.getByRole('button', { name: 'Создать ссылку-приглашение' }).click();
    await expect(form.locator('.form-err')).toHaveText('Укажите корректный email.');
    await form.locator('input[name=email]').fill(email);
    await form.locator('select[name=role]').selectOption('member');
    await form.locator('input[name=budget]').fill('25');
    expireStepup(ADMIN.email);
    await form.getByRole('button', { name: 'Создать ссылку-приглашение' }).click();
    await confirmWithPassword(page, ADMIN.password);

    const linkInput = page.locator('#lo-inp');
    await expect(linkInput).toHaveValue(/^http:\/\/localhost:3210\/#invite=[A-Za-z0-9_-]{20,}$/);
    await expect(page.locator('.lo-warn')).toContainText('Ссылка показывается один раз');
    const link = await linkInput.inputValue();
    await page.getByRole('button', { name: 'Скопировать' }).click();
    await expect(page.locator('.toast', { hasText: 'Ссылка скопирована.' })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(link);
    const item = page.locator('.li', { hasText: email });
    await expect(item.locator('.pill')).toContainText('Активно до');
    // Окно step-up: следующее действие в течение 5 минут после подтверждения — без повторного пароля
    await form.locator('input[name=email]').fill(uniqueEmail('window'));
    await form.getByRole('button', { name: 'Создать ссылку-приглашение' }).click();
    await expect(page.locator('#lo-inp')).not.toHaveValue(link);
    await expect(page.locator('#lo-inp')).toHaveValue(/#invite=/);
    await expect(page.locator('.m-card', { hasText: 'Подтвердите действие' })).toHaveCount(0);
    // Ссылка не показывается повторно после смены вкладки
    await page.getByRole('tab', { name: 'Пользователи' }).click();
    await page.getByRole('tab', { name: 'Приглашения' }).click();
    await expect(page.locator('.li', { hasText: email })).toBeVisible();
    await expect(page.locator('#lo-inp')).toHaveCount(0);

    // Принятие приглашения в отдельном браузерном контексте
    const ctx2 = await newContextWithIp(browser);
    const p2 = await ctx2.newPage();
    const errors2 = watchConsole(p2);
    const urls = [];
    p2.on('request', (r) => urls.push(r.url()));
    const token = link.split('#invite=')[1];
    await p2.goto(link);
    await expect(p2.getByRole('heading', { name: 'Добро пожаловать в студию' })).toBeVisible();
    const inv = p2.locator('#inv-form');
    await expect(inv.locator('input[name=email]')).toHaveValue(email);
    await inv.locator('input[name=name]').fill('Новый Участник');
    await inv.locator('input[name=password]').fill(MEMBER_PASSWORD);
    await inv.locator('input[name=password2]').fill(MEMBER_PASSWORD);
    await gate('accept');
    await inv.getByRole('button', { name: 'Принять приглашение' }).click();
    await p2.getByRole('button', { name: 'Позже' }).click();
    await expect(p2.locator('#send-btn')).toBeVisible();
    await expect(p2.locator('.hbtn.user')).toContainText('Новый Участник');
    await expect(p2.locator('.hbtn[data-action="cabinet"]')).toHaveCount(0);
    // Токен приглашения не уходит в URL запросов (проверка и принятие — POST с токеном в теле)
    expect(urls.filter((u) => u.includes(token))).toEqual([]);
    expect(urls.some((u) => u.endsWith('/api/invites/check'))).toBeTruthy();
    expect(urls.some((u) => u.endsWith('/api/invites/accept'))).toBeTruthy();
    expect(errors2).toEqual([]);
    await ctx2.close();

    // Повторно ссылка недействительна
    const ctx3 = await newContextWithIp(browser);
    const p3 = await ctx3.newPage();
    await p3.goto(link);
    await expect(p3.getByRole('heading', { name: 'Приглашение недействительно' })).toBeVisible();
    // Новый участник входит по паролю; кабинет ему недоступен
    await uiLogin(p3, { email, password: MEMBER_PASSWORD });
    await expect(p3.locator('#send-btn')).toBeVisible();
    await p3.goto('/#cabinet/users');
    await expect(p3.locator('.toast', { hasText: 'Кабинет доступен только администратору.' })).toBeVisible();
    await expect(p3.locator('#send-btn')).toBeVisible();
    await ctx3.close();

    // У админа: приглашение использовано, бюджет из приглашения применён
    await page.getByRole('tab', { name: 'Пользователи' }).click();
    await page.getByRole('tab', { name: 'Приглашения' }).click();
    await expect(page.locator('.li', { hasText: email }).locator('.pill')).toContainText('Использовано');
    await page.getByRole('tab', { name: 'Пользователи' }).click();
    const row = page.locator('tr', { hasText: email });
    await expect(row.locator('input[data-f="monthlyBudgetUsd"]')).toHaveValue('25');
    await expect(row.locator('select[data-f="role"]')).toHaveValue('member');
    expect(errors).toEqual([]);
  });

  test('отзыв приглашения (step-up) делает ссылку недействительной', async ({ page }) => {
    const errors = watchConsole(page, { allow: STEPUP });
    const email = uniqueEmail('revoked');
    const { link, token } = await createInvite(admin, { email, role: 'viewer' });
    await loginInPage(page, ADMIN, '#cabinet/invites');
    const item = page.locator('.li', { hasText: email });
    await item.getByRole('button', { name: 'Отозвать' }).click();
    expireStepup(ADMIN.email);
    await page.locator('.m-card', { hasText: 'Отозвать приглашение?' }).getByRole('button', { name: 'Отозвать' }).click();
    await confirmWithPassword(page, ADMIN.password);
    await expect(page.locator('.toast', { hasText: 'Приглашение отозвано.' })).toBeVisible();
    const info = await (await page.request.post('/api/invites/check', { data: { token } })).json();
    expect(info.valid).toBe(false);
    // Принять отозванное приглашение нельзя
    await gate('accept');
    const acc = await page.request.post('/api/invites/accept', { data: { token, name: 'Никто', password: MEMBER_PASSWORD } });
    expect(acc.status()).toBe(410);
    expect(link).toContain(token);
    expect(errors).toEqual([]);
  });

  test('смена роли участник → наблюдатель: сессии сброшены, наблюдатель не может запускать прогоны', async ({ page, browser, playwright }) => {
    const errors = watchConsole(page, { allow: STEPUP });
    const user = await createUser(playwright, admin, { prefix: 'role' });
    const userApi = await sessionFor(playwright, user);
    const ownRun = await createRunApi(userApi, 'Роль: прогон участника до смены роли');
    await userApi.dispose();
    // Участник открыл свой прогон (поток SSE) и архив
    const ctxB = await newContextWithIp(browser);
    const pB = await ctxB.newPage();
    const errorsB = watchConsole(pB, { allow: [/\/api\//] });
    await loginInPage(pB, user, `#run=${ownRun.id}`);
    await expect(pB.locator('.msg.me').first()).toBeVisible();
    await pB.locator('.hbtn[data-action="archive"]').click();
    await expect(pB.locator('.arch-overlay')).toBeVisible();

    await loginInPage(page, ADMIN, '#cabinet/users');
    const row = page.locator(`tr[data-uid="${user.id}"]`);
    await expect(row.locator('[data-action="save-user"]')).toBeDisabled();
    await row.locator('select[data-f="role"]').selectOption('viewer');
    await expect(row).toHaveClass(/dirty/);
    expireStepup(ADMIN.email);
    await row.locator('[data-action="save-user"]').click();
    await confirmWithPassword(page, ADMIN.password);
    await expect(page.locator('.toast', { hasText: `Сохранено: ${user.name}` })).toBeVisible();
    await expect(page.locator(`tr[data-uid="${user.id}"] select[data-f="role"]`)).toHaveValue('viewer');

    // Сессия участника закрыта сервером: поток SSE получает «revoked», студия сама уводит на вход
    await expect(pB.locator('.toast', { hasText: 'Сессия завершена — войдите снова.' })).toBeVisible({ timeout: 10_000 });
    await expect(pB.getByRole('heading', { name: 'Вход в студию' })).toBeVisible();
    // Архив, открытый в момент истечения сессии, не остаётся поверх формы входа (исправлено в public/)
    await expect(pB.locator('.arch-overlay')).toHaveCount(0);

    // Вход наблюдателем: поле задачи и отправка заблокированы
    await uiLogin(pB, user);
    const ta = pB.locator('#dock-input');
    await expect(ta).toBeDisabled();
    await expect(ta).toHaveAttribute('placeholder', 'Роль «наблюдатель» не может запускать прогоны');
    await expect(pB.locator('#send-btn')).toBeDisabled();
    await expect(pB.locator('.empty-state .es-s.warn')).toContainText('нет права запускать прогоны');
    await expect(pB.locator('#dock-opts .seg')).toHaveCount(0);
    // API: наблюдатель получает 403 (в той же сессии)
    const csrf = (await (await pB.request.get('/api/auth/state')).json()).csrf;
    await gate('runs');
    const r = await pB.request.post('/api/runs', { headers: { 'X-CSRF-Token': csrf }, data: { task: 'Наблюдатель пробует запустить прогон', mode: 'auto' } });
    expect(r.status()).toBe(403);
    expect((await r.json()).error.code).toBe('forbidden');
    await ctxB.close();
    expect(errorsB).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('нельзя понизить или отключить последнего администратора (UI и API)', async ({ page }) => {
    const errors = watchConsole(page, { allow: STEPUP });
    await loginInPage(page, ADMIN, '#cabinet/users');
    const me = admin.user.id;
    const row = page.locator(`tr[data-uid="${me}"]`);
    await expect(row).toContainText('(вы)');

    await row.locator('select[data-f="role"]').selectOption('member');
    await row.locator('[data-action="save-user"]').click();
    const warn = page.locator('.m-card', { hasText: 'Изменить собственный доступ?' });
    expireStepup(ADMIN.email);
    await warn.getByRole('button', { name: 'Изменить' }).click();
    await confirmWithPassword(page, ADMIN.password);
    await expect(page.locator('.toast.error')).toContainText('Нельзя снять права администратора или отключить самого себя');

    await page.reload();
    const row2 = page.locator(`tr[data-uid="${me}"]`);
    await expect(row2.locator('select[data-f="role"]')).toHaveValue('admin');
    await row2.locator('select[data-f="status"]').selectOption('disabled');
    await row2.locator('[data-action="save-user"]').click();
    expireStepup(ADMIN.email);
    await page.locator('.m-card', { hasText: 'Изменить собственный доступ?' }).getByRole('button', { name: 'Изменить' }).click();
    await confirmWithPassword(page, ADMIN.password);
    await expect(page.locator('.toast.error')).toContainText('Нельзя снять права администратора или отключить самого себя');

    for (const body of [{ role: 'member' }, { role: 'viewer' }, { status: 'disabled' }]) {
      const r = await admin.patch(`/api/admin/users/${me}`, body, { stepup: true, expectOk: false });
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.json.error.code).toBe('validation');
    }
    const users = (await admin.get('/api/admin/users')).json.users;
    expect(users.filter((u) => u.role === 'admin' && u.status === 'active').map((u) => u.id)).toContain(me);
    expect(errors).toEqual([]);
  });

  test('отключённого администратора можно понизить: правило «последний админ» считает только активных', async ({ playwright }) => {
    // routes-admin.js:40-43 — проверка не учитывает, что сам изменяемый админ уже отключён.
    serverBug(test, 'понижение ОТКЛЮЧЁННОГО администратора отклоняется «Должен остаться хотя бы один активный администратор» (server/routes-admin.js:41)');
    const second = await createUser(playwright, admin, { role: 'admin', prefix: 'admin2' });
    await admin.patch(`/api/admin/users/${second.id}`, { status: 'disabled' }, { stepup: true });
    const r = await admin.patch(`/api/admin/users/${second.id}`, { role: 'member' }, { stepup: true, expectOk: false });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
  });

  test('видимость прогонов: чужой приватный недоступен (UI и API), командный виден без права управления', async ({ page, playwright }) => {
    test.setTimeout(120_000);
    const owner = await poolUser(playwright, admin, 'm1');
    const other = await poolUser(playwright, admin, 'm2');
    const ownerApi = await sessionFor(playwright, owner);
    const priv = await createRunApi(ownerApi, 'Приватный прогон: экран лимитов', { visibility: 'private', depth: 'quick' });
    const team = await createRunApi(ownerApi, 'Командный прогон: экран вкладов', { visibility: 'team' });
    await waitRunStatus(ownerApi, priv.id, 'awaiting_approval');
    await approveApi(ownerApi, priv.id);
    const privDone = await waitRunStatus(ownerApi, priv.id, 'done');
    await waitRunStatus(ownerApi, team.id, 'awaiting_approval');
    const art = privDone.artifacts[0];
    const proto = privDone.artifacts.find((a) => a.kind === 'html');

    // API другого участника: всё про приватный прогон — 404
    const otherApi = await sessionFor(playwright, other);
    for (const p of [`/api/runs/${priv.id}`, `/api/runs/${priv.id}/bundle`, `/api/runs/${priv.id}/events`, `/api/artifacts/${art.id}`]) {
      const r = await otherApi.get(p, { expectOk: false });
      expect(r.status, p).toBe(404);
    }
    for (const p of [`/api/runs/${priv.id}/stop`, `/api/runs/${priv.id}/replan`, `/api/runs/${team.id}/approve`, `/api/runs/${team.id}/reject`]) {
      const r = await otherApi.post(p, { feedback: 'x', via: 'web', password: MEMBER_PASSWORD }, { expectOk: false });
      expect(r.status, p).toBe(404);
    }
    const pr = await otherApi.ctx.get(`/proto/${proto.id}`);
    expect(pr.status()).toBe(404);
    const vis = await otherApi.patch(`/api/runs/${team.id}`, { visibility: 'private' }, { expectOk: false });
    expect(vis.status).toBe(404);
    const all = (await otherApi.get('/api/runs?scope=all')).json.runs;
    expect(all.map((r) => r.id)).not.toContain(priv.id);
    const teamList = (await otherApi.get('/api/runs?scope=team')).json.runs.map((r) => r.id);
    expect(teamList).toContain(team.id);
    expect(teamList).not.toContain(priv.id);
    // Админ видит всё
    expect((await admin.get(`/api/runs/${priv.id}`)).status).toBe(200);

    // UI: прямой URL на приватный прогон
    const errors = watchConsole(page, { allow: [/\/api\/runs\//] });
    await loginInPage(page, other, `#run=${priv.id}`);
    await expect(page.locator('.empty-state.err .es-t')).toHaveText('Не удалось открыть прогон');
    await expect(page.locator('.empty-state.err .es-s')).toHaveText('Прогон не найден или у вас нет к нему доступа.');
    // Командный прогон: виден, но утверждать может только владелец
    await page.goto(`/#run=${team.id}`);
    await expect(page.locator('.plan-card.active')).toBeVisible();
    await expect(page.locator('.plan-card .plan-state')).toHaveText('Ждёт утверждения владельцем прогона.');
    await expect(page.getByRole('button', { name: 'Утвердить и запустить' })).toHaveCount(0);
    await expect(page.locator('.tb-s')).toContainText(owner.name);
    await expect(page.locator('[data-action="toggle-vis"]')).toHaveCount(0);
    // Владелец делает прогон приватным: поток коллеги отзывается, коллегу возвращает в студию
    await ownerApi.patch(`/api/runs/${team.id}`, { visibility: 'private' });
    await expect(page.locator('.toast', { hasText: 'Доступ к прогону закрыт' })).toBeVisible({ timeout: 10_000 });
    await expect(page).toHaveURL(/#studio$/);
    await expect(page.locator('#topbar .conn')).toHaveCount(0);
    await ownerApi.patch(`/api/runs/${team.id}`, { visibility: 'team' });
    // Архив «Команда»
    await page.locator('.hbtn[data-action="archive"]').click();
    await page.locator('.arch-scope [data-scope="team"]').click();
    await expect(page.locator('.arch-item', { hasText: 'Командный прогон' })).toBeVisible();
    await expect(page.locator('.arch-item', { hasText: 'Приватный прогон' })).toHaveCount(0);
    await expect(page.locator('.arch-item', { hasText: 'Командный прогон' }).locator('[data-a="del"]')).toHaveCount(0);

    await ownerApi.post(`/api/runs/${team.id}/reject`, {});
    await ownerApi.dispose();
    await otherApi.dispose();
    expect(errors).toEqual([]);
  });

  test('вкладки кабинета: расходы, журнал аудита, скиллы (сохранение со step-up), настройки', async ({ page }) => {
    const errors = watchConsole(page, { allow: STEPUP });
    await loginInPage(page, ADMIN, '#cabinet/usage');
    await expect(page.locator('.kpi-v')).toHaveText(/^\$\d+\.\d{2}$/);
    await expect(page.locator('.bar-row').first()).toBeVisible();

    await page.getByRole('tab', { name: 'Журнал аудита' }).click();
    await expect(page.locator('.au-act', { hasText: 'admin.invite_created' }).first()).toBeVisible();
    await expect(page.locator('.au-act', { hasText: 'admin.user_updated' }).first()).toBeVisible();

    await page.getByRole('tab', { name: 'Скиллы агентов' }).click();
    await page.locator('[data-action="skill"][data-agent="doc"]').click();
    const ta = page.locator('#sk-form textarea[name=content]');
    await expect(ta).not.toHaveValue('');
    const before = await ta.inputValue();
    await ta.fill(`${before}\n\n<!-- e2e: правка скилла из кабинета -->\n`);
    await expect(page.locator('.sk-state')).toHaveText('Есть несохранённые изменения');
    expireStepup(ADMIN.email);
    await page.locator('#sk-form').getByRole('button', { name: 'Сохранить' }).click();
    await confirmWithPassword(page, ADMIN.password);
    await expect(page.locator('.toast', { hasText: 'Скилл сохранён.' })).toBeVisible();
    await expect(page.locator('.sk-state')).toHaveText(/Сохранено, версия \d+/);
    const sk = (await admin.get('/api/admin/skills/doc')).json;
    expect(sk.source).toBe('db');
    expect(sk.content).toContain('e2e: правка скилла');

    await page.getByRole('tab', { name: 'Настройки' }).click();
    const set = page.locator('#set-form');
    await set.locator('input[name=def]').fill('50');
    expireStepup(ADMIN.email);
    await set.getByRole('button', { name: 'Сохранить' }).click();
    await confirmWithPassword(page, ADMIN.password);
    await expect(page.locator('.toast', { hasText: 'Настройки сохранены.' })).toBeVisible();
    expect((await admin.get('/api/admin/settings')).json.defaultUserBudgetUsd).toBe(50);
    expect(errors).toEqual([]);
  });
});

