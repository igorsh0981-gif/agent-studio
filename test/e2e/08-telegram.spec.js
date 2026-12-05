'use strict';
// 8. Telegram Mini App (/tg/) вне Telegram и заголовки CSP главной страницы и Mini App.
// Скрипт https://telegram.org/js/telegram-web-app.js в песочнице недоступен: подменяем его заглушкой,
// которая ведёт себя как настоящий скрипт вне Telegram (initData пустой), или блокируем совсем.
const { test, expect, watchConsole, ensureAdmin } = require('./helpers');

const TG_SCRIPT = 'https://telegram.org/js/telegram-web-app.js';
const stub = (initData) => `window.Telegram = { WebApp: {
  initData: ${JSON.stringify(initData)}, initDataUnsafe: {}, version: '6.0', platform: 'unknown',
  isVersionAtLeast: function () { return false; }, ready: function () {}, expand: function () {}, close: function () {},
  openLink: function (u) { window.__opened = u; }, showConfirm: function (m, cb) { cb(true); },
  enableClosingConfirmation: function () {}, disableClosingConfirmation: function () {}
} };`;

test.describe('Telegram Mini App', () => {
  test.beforeAll(async ({ playwright }) => { await ensureAdmin(playwright); });

  test('вне Telegram (скрипт Telegram загружен, initData пуст): понятное сообщение и ссылка на веб-версию', async ({ page }) => {
    const errors = watchConsole(page);
    await page.route(TG_SCRIPT, (r) => r.fulfill({ contentType: 'application/javascript', body: stub('') }));
    await page.goto('/tg/');
    await expect(page.getByRole('heading', { name: 'Откройте через бота' })).toBeVisible();
    await expect(page.locator('.hint')).toContainText('работает внутри Telegram');
    const link = page.getByRole('link', { name: 'Открыть веб-версию' });
    await expect(link).toHaveAttribute('href', '/');
    await link.click();
    await expect(page.getByRole('heading', { name: 'Вход в студию' })).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('скрипт Telegram недоступен (заблокирован сетью): то же сообщение, без ошибок JS', async ({ page }) => {
    const errors = watchConsole(page);
    await page.route(TG_SCRIPT, (r) => r.abort('blockedbyclient'));
    await page.goto('/tg');
    await expect(page.getByRole('heading', { name: 'Откройте через бота' })).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('initData есть, но бот на сервере не настроен: понятная ошибка; tgWebAppData убран из адреса', async ({ page }) => {
    const errors = watchConsole(page, { allow: [/\/api\/tg\/auth/] });
    const initData = 'query_id=AAE&user=%7B%22id%22%3A42%7D&auth_date=1796299000&hash=deadbeef';
    await page.route(TG_SCRIPT, (r) => r.fulfill({ contentType: 'application/javascript', body: stub(initData) }));
    const auth = page.waitForResponse((r) => r.url().endsWith('/api/tg/auth'));
    await page.goto(`/tg/#tgWebAppData=${encodeURIComponent(initData)}&tgWebAppVersion=6.0&tgWebAppPlatform=unknown`);
    expect((await auth).status()).toBe(503);
    await expect(page.getByRole('heading', { name: 'Не удалось открыть студию' })).toBeVisible();
    await expect(page.locator('.hint')).toContainText('Вход через Telegram не настроен на сервере');
    await expect(page.getByRole('button', { name: 'Повторить' })).toBeVisible();
    expect(page.url()).not.toContain('tgWebAppData');
    expect(errors).toEqual([]);
  });

  test('утверждение из Mini App: ответ 202 telegram_confirm показывается как «подтвердите в чате», а не «утверждён»', async ({ page }) => {
    // Контракт UI: ответы сервера подменены (на e2e-сервере нет бота, initData не подписать).
    const errors = watchConsole(page, { allow: [/\/api\/runs\/r1\/events/] });
    const run = {
      id: 'r1', title: 'Экран вкладов', task: 'Экран вкладов', status: 'awaiting_approval', mode: 'auto', depth: 'standard',
      visibility: 'private', costUsd: 0, estimate: { lowUsd: 0.4, highUsd: 0.9 }, owner: { id: 'u1', name: 'Тест Телеграм' },
      plan: { summary: 'План', excluded: [], steps: [{ id: 's1', agent: 'ba', title: 'Требования', instructions: 'Сделай', dependsOn: [], criteria: ['Готово'] }] },
    };
    let approveBody = null;
    await page.route(TG_SCRIPT, (r) => r.fulfill({ contentType: 'application/javascript', body: stub('query_id=AAE&user=%7B%22id%22%3A42%7D&hash=x') }));
    await page.route('**/api/tg/auth', (r) => r.fulfill({ json: { user: { id: 'u1', name: 'Тест Телеграм', role: 'member' }, csrf: 'csrf-tg' } }));
    await page.route('**/api/agents', (r) => r.fulfill({ json: { agents: [] } }));
    await page.route('**/api/runs/r1', (r) => r.fulfill({ json: { run, steps: [], artifacts: [] } }));
    await page.route('**/api/runs/r1/events', (r) => r.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: 'retry: 60000\n\nevent: sync\ndata: {}\n\n' }));
    await page.route('**/api/runs/r1/approve', (r) => {
      approveBody = r.request().postDataJSON();
      return r.fulfill({ status: 202, json: { pending: 'telegram_confirm', message: 'Подтвердите утверждение кнопкой в чате с ботом', run } });
    });
    page.on('dialog', (d) => d.accept());
    await page.goto('/tg/#run=r1');
    const approve = page.getByRole('button', { name: 'Утвердить отпечатком или Face ID' });
    await approve.click();
    await expect(page.locator('#toast')).toHaveText('Подтвердите утверждение кнопкой в чате с ботом');
    expect(approveBody).toMatchObject({ via: 'telegram' });
    await expect(page.locator('#toast')).not.toContainText('План утверждён');
    await expect(approve).toBeVisible(); // план по-прежнему ждёт утверждения
    expect(errors).toEqual([]);
  });

  test('CSP и защита от встраивания: / и /tg/', async ({ request }) => {
    const root = await request.get('/');
    expect(root.status()).toBe(200);
    const csp = root.headers()['content-security-policy'];
    for (const d of ["default-src 'self'", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "object-src 'none'", "form-action 'self'"]) {
      expect(csp, d).toContain(d);
    }
    const scriptSrc = csp.split(';').map((x) => x.trim()).find((x) => x.startsWith('script-src'));
    expect(scriptSrc).toBe("script-src 'self'"); // telegram.org разрешён только Mini App
    expect(scriptSrc).not.toContain('unsafe-inline');
    expect(scriptSrc).not.toContain('unsafe-eval');
    expect(root.headers()['x-frame-options']).toBe('DENY');
    expect(root.headers()['x-content-type-options']).toBe('nosniff');

    for (const path of ['/tg/', '/tg']) {
      const tg = await request.get(path);
      expect(tg.status(), path).toBe(200);
      const c = tg.headers()['content-security-policy'];
      expect(c, path).toContain("default-src 'self'");
      expect(c, path).toContain('https://telegram.org');
      expect(c, path).toContain('frame-ancestors https://web.telegram.org https://*.telegram.org');
      expect(c, path).not.toContain("frame-ancestors 'none'");
      expect(tg.headers()['x-frame-options'], path).toBeUndefined();
    }
    // Скрипты Mini App отдаются с CSP Mini App и правильным типом
    const js = await request.get('/tg/tg.js');
    expect(js.headers()['content-type']).toContain('javascript');
    for (const p of ['/shared/mask.js', '/vendor/simplewebauthn-browser.js', '/js/app.js']) {
      expect((await request.get(p)).headers()['content-type'], p).toContain('javascript');
    }
  });
});
