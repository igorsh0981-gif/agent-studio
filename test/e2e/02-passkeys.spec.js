'use strict';
// 2. Passkeys через виртуальный аутентификатор Chrome (CDP WebAuthn):
// регистрация из предложения после приглашения и из профиля, вход по passkey, step-up биометрией.
// Администратор остаётся без passkey (другие файлы подтверждают его действия паролем), поэтому
// сценарии идут на приглашённых участниках.
const {
  test, expect, MEMBER_PASSWORD, adminApi, createInvite, createUser, uniqueEmail, loginInPage,
  watchConsole, addVirtualAuthenticator, sendTask, planCard, expireStepup, gate,
} = require('./helpers');

test.describe('Passkeys (виртуальный аутентификатор)', () => {
  let admin;
  test.beforeAll(async ({ playwright }) => { admin = await adminApi(playwright); });
  test.afterAll(async () => { await admin.dispose(); });

  test('приглашение → «Включить» passkey → выход → вход по passkey → step-up passkey при утверждении плана', async ({ page }) => {
    const errors = watchConsole(page, { allow: [/\/approve$/] });
    const auth = await addVirtualAuthenticator(page);
    const email = uniqueEmail('pk');
    const { link } = await createInvite(admin, { email, role: 'member' });

    await page.goto(link);
    await expect(page.getByRole('heading', { name: 'Добро пожаловать в студию' })).toBeVisible();
    const form = page.locator('#inv-form');
    await expect(form.locator('input[name=email]')).toHaveValue(email);
    await expect(page.locator('.auth-p').first()).toContainText('Участник');
    await form.locator('input[name=name]').fill('Пасскей Участник');
    await form.locator('input[name=password]').fill(MEMBER_PASSWORD);
    await form.locator('input[name=password2]').fill(MEMBER_PASSWORD);
    await gate('accept');
    await form.getByRole('button', { name: 'Принять приглашение' }).click();

    await expect(page.getByRole('heading', { name: 'Включить вход по Face ID / отпечатку?' })).toBeVisible();
    await page.locator('#pk-form input[name=dev]').fill('E2E виртуальный ключ');
    const reg = page.waitForResponse((r) => r.url().endsWith('/api/auth/passkey/register/verify'));
    await page.getByRole('button', { name: 'Включить' }).click();
    expect((await reg).status()).toBe(200);
    await expect(page.locator('#send-btn')).toBeVisible();

    const creds = await auth.credentials();
    expect(creds).toHaveLength(1);
    expect(creds[0].isResidentCredential).toBe(true);
    const me = await (await page.request.get('/api/me')).json();
    expect(me.user.hasPasskey).toBe(true);
    expect(me.passkeys.map((k) => k.name)).toEqual(['E2E виртуальный ключ']);

    // Выход и вход по passkey (discoverable, без email)
    await page.locator('.hbtn[data-action="profile"]').click();
    await page.getByRole('button', { name: 'Выйти', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Вход в студию' })).toBeVisible();
    const login = page.waitForResponse((r) => r.url().endsWith('/api/auth/passkey/login/verify'));
    await page.getByRole('button', { name: /Войти с Face ID или отпечатком/ }).click();
    expect((await login).status()).toBe(200);
    await expect(page.locator('#send-btn')).toBeVisible();
    await expect(page.locator('.hbtn.user')).toContainText('Пасскей Участник');

    // Утверждение плана: step-up биометрией, без диалога пароля
    const { run } = await sendTask(page, 'Passkey: история транзакций по карте, экран и API');
    await expect(planCard(page)).toBeVisible({ timeout: 30_000 });
    expireStepup(email); // окно после входа по passkey закрыто — сервер потребует подтверждение
    const stepupVerify = page.waitForResponse((r) => r.url().endsWith('/api/auth/stepup/verify'));
    const approveOk = page.waitForResponse((r) => /\/approve$/.test(r.url()) && r.status() === 200);
    await planCard(page).getByRole('button', { name: 'Утвердить и запустить' }).click();
    expect((await stepupVerify).status()).toBe(200);
    await approveOk;
    await expect(page.locator('.toast', { hasText: 'План утверждён' })).toBeVisible();
    await expect(page.locator('.m-card', { hasText: 'Подтвердите действие' })).toHaveCount(0);
    const r = await (await page.request.get(`/api/runs/${run.id}`)).json();
    expect(['running', 'done']).toContain(r.run.status);
    expect(r.run.approvedVia).toBe('web');
    // ключ использован: lastUsedAt заполнен
    const me2 = await (await page.request.get('/api/me')).json();
    expect(me2.passkeys[0].lastUsedAt).toBeTruthy();
    expect(errors).toEqual([]);
  });

  test('профиль: добавить устройство, повторная регистрация того же ключа, удаление со step-up passkey', async ({ page, playwright }) => {
    const errors = watchConsole(page, { allow: [/\/api\/me\/passkeys\//, /register\/verify/] });
    const user = await createUser(playwright, admin, { prefix: 'pkprof' });
    await addVirtualAuthenticator(page);
    await loginInPage(page, user, '#profile');
    await expect(page.getByRole('heading', { name: 'Профиль' })).toBeVisible();
    await expect(page.getByText('Passkey ещё не добавлен')).toBeVisible();

    const pkForm = page.locator('#pk-form');
    await pkForm.locator('input[name=dev]').fill('Ноутбук E2E');
    await pkForm.getByRole('button', { name: '+ Добавить устройство' }).click();
    await expect(page.locator('.toast', { hasText: 'Устройство добавлено.' })).toBeVisible();
    const keyRow = page.locator('.li', { hasText: 'Ноутбук E2E' });
    await expect(keyRow).toBeVisible();

    // Тот же аутентификатор повторно: excludeCredentials → понятное сообщение
    await page.locator('#pk-form').getByRole('button', { name: '+ Добавить устройство' }).click();
    await expect(page.locator('.toast', { hasText: 'Это устройство уже зарегистрировано.' })).toBeVisible();

    // Удаление требует step-up: у пользователя есть passkey → подтверждение биометрией
    expireStepup(user.email);
    const stepup = page.waitForResponse((r) => r.url().endsWith('/api/auth/stepup/verify'));
    await keyRow.getByRole('button', { name: /Удалить/ }).click();
    await page.locator('.m-card').getByRole('button', { name: 'Удалить' }).click();
    expect((await stepup).status()).toBe(200);
    await expect(page.locator('.toast', { hasText: 'Устройство удалено.' })).toBeVisible();
    await expect(page.getByText('Passkey ещё не добавлен')).toBeVisible();
    await expect(page.locator('.m-card', { hasText: 'Подтвердите действие' })).toHaveCount(0);
    expect(errors).toEqual([]);
  });
});
