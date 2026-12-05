'use strict';
// 1. Первичная настройка, вход/выход, неверный пароль (блокировка после серии неудач — в 10-mock-variants).
// Каталог данных очищается при каждом запуске, поэтому первый тест набора создаёт администратора через UI.
const { test, expect, ADMIN, SETUP_TOKEN, uiLogin, watchConsole, gate } = require('./helpers');

test.describe.configure({ mode: 'serial' });

test.describe('Первичная настройка и вход', () => {
  test('первичная настройка по ссылке #setup=<токен>: проверки формы, создание администратора, «Позже»', async ({ page, request }) => {
    const errors = watchConsole(page, { allow: [/\/api\/setup/] });
    const st = await (await request.get('/api/auth/state')).json();
    test.skip(!st.setupRequired, 'Студия уже настроена (файл запущен не первым) — сценарий настройки неприменим');

    await page.goto(`/#setup=${SETUP_TOKEN}`);
    await expect(page.getByRole('heading', { name: 'Первичная настройка' })).toBeVisible();
    const form = page.locator('#setup-form');
    // Токен из ссылки подставляется в форму и убирается из адресной строки (не остаётся в истории)
    await expect(form.locator('input[name=token]')).toHaveValue(SETUP_TOKEN);
    await expect(page).toHaveURL(/#setup$/);

    await form.locator('input[name=name]').fill(ADMIN.name);
    await form.locator('input[name=email]').fill(ADMIN.email);
    // Клиентская проверка длины и совпадения пароля
    await form.locator('input[name=password]').fill('short');
    await form.locator('input[name=password2]').fill('short');
    await form.getByRole('button', { name: 'Создать администратора' }).click();
    await expect(form.locator('.form-err')).toHaveText('Пароль должен быть не короче 12 символов.');
    await form.locator('input[name=password]').fill(ADMIN.password);
    await form.locator('input[name=password2]').fill(ADMIN.password + 'x');
    await form.getByRole('button', { name: 'Создать администратора' }).click();
    await expect(form.locator('.form-err')).toHaveText('Пароли не совпадают.');
    // Неверный токен — ответ сервера показан в форме
    await form.locator('input[name=password2]').fill(ADMIN.password);
    await form.locator('input[name=token]').fill('wrong-token');
    await form.getByRole('button', { name: 'Создать администратора' }).click();
    await expect(form.locator('.form-err')).toHaveText('Неверный токен настройки');
    // Верный токен
    await form.locator('input[name=token]').fill(SETUP_TOKEN);
    await form.getByRole('button', { name: 'Создать администратора' }).click();

    await expect(page.getByRole('heading', { name: 'Включить вход по Face ID / отпечатку?' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Включить' })).toBeVisible();
    await page.getByRole('button', { name: 'Позже' }).click();

    await expect(page.locator('#send-btn')).toBeVisible();
    await expect(page.locator('.hbtn.user')).toContainText(ADMIN.name);
    await expect(page.locator('.hbtn[data-action="cabinet"]')).toBeVisible();

    // Повторная настройка невозможна
    const again = await request.post('/api/setup', { data: { token: SETUP_TOKEN, email: 'x@e2e.uz', name: 'X', password: 'Another-Passw0rd-1' } });
    expect(again.status()).toBe(409);
    expect((await again.json()).error.code).toBe('setup_done');
    const st2 = await (await request.get('/api/auth/state')).json();
    expect(st2.setupRequired).toBe(false);
    expect(errors).toEqual([]);
  });

  test('выход и вход по паролю; неверный пароль и неизвестная почта — одинаковое сообщение', async ({ page }) => {
    const errors = watchConsole(page, { allow: [/\/api\/auth\/login/] });
    // Счётчик оверлеев «загрузка систем» (появляется и исчезает сам)
    await page.addInitScript(() => {
      window.__boot = 0;
      document.addEventListener('DOMContentLoaded', () => new MutationObserver((ms) => ms.forEach((m) => m.addedNodes.forEach((n) => {
        if (n.classList && n.classList.contains('boot')) window.__boot += 1;
      }))).observe(document.body, { childList: true }));
    });
    await uiLogin(page, ADMIN);
    // «Загрузка систем» после входа и затем студия
    await expect(page.locator('#send-btn')).toBeVisible();
    await expect(page.locator('.boot')).toHaveCount(0, { timeout: 5_000 });
    expect(await page.evaluate(() => window.__boot)).toBe(1);
    await expect(page.locator('.hbtn.user')).toContainText(ADMIN.name);

    // Выход из профиля
    await page.locator('.hbtn[data-action="profile"]').click();
    await expect(page.getByRole('heading', { name: 'Профиль' })).toBeVisible();
    await page.getByRole('button', { name: 'Выйти', exact: true }).click();
    await expect(page.locator('.toast', { hasText: 'Вы вышли из студии.' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Вход в студию' })).toBeVisible();
    const st = await (await page.request.get('/api/auth/state')).json();
    expect(st.user).toBeNull();
    // Закрытые маршруты уводят на вход (страница открывается заново — как по ссылке из закладки)
    await page.goto('about:blank');
    await page.goto('/#cabinet/users');
    await expect(page.getByRole('heading', { name: 'Вход в студию' })).toBeVisible();
    await expect(page).toHaveURL(/#login$/);

    // Неверный пароль
    const form = page.locator('#login-form');
    await form.locator('input[name=email]').fill(ADMIN.email);
    await form.locator('input[name=password]').fill('Wrong-Passw0rd-123');
    await gate('login');
    await form.getByRole('button', { name: 'Войти' }).click();
    await expect(form.locator('.form-err')).toHaveText('Неверный email или пароль.');
    // Неизвестная почта — то же сообщение (нет перебора учётных записей)
    await form.locator('input[name=email]').fill('nobody@e2e.uz');
    await form.locator('input[name=password]').fill('Wrong-Passw0rd-123');
    await gate('login');
    await form.getByRole('button', { name: 'Войти' }).click();
    await expect(form.locator('.form-err')).toHaveText('Неверный email или пароль.');
    // Пустые поля — клиентская проверка
    await form.locator('input[name=password]').fill('');
    await form.getByRole('button', { name: 'Войти' }).click();
    await expect(form.locator('.form-err')).toHaveText('Введите email и пароль.');

    // Верный пароль: после входа — возврат на запрошенный ранее экран (кабинет)
    await form.locator('input[name=email]').fill(ADMIN.email);
    await form.locator('input[name=password]').fill(ADMIN.password);
    await gate('login');
    await form.getByRole('button', { name: 'Войти' }).click();
    await expect(page.getByRole('heading', { name: 'Кабинет администратора' })).toBeVisible();
    expect(errors).toEqual([]);
  });
  // Блокировка после серии неудач — в 10-mock-variants.spec.js: на общем сервере все запросы e2e идут
  // с одного адреса и упираются в лимит 10 входов/мин раньше, чем срабатывает блокировка.

});
