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

  test('скриншот в Mini App: автозакраска на телефоне, в задачу уходит только закрашенная копия', async ({ page, browser }) => {
    test.setTimeout(120_000);
    const errors = watchConsole(page);
    // экран с телефоном и картой
    const ctx2 = await browser.newContext({ viewport: { width: 700, height: 260 } });
    const p2 = await ctx2.newPage();
    await p2.setContent('<body style="margin:0;background:#fff;font:28px Arial;padding:24px"><div>Телефон: +998 90 123 45 67</div><div style="margin-top:24px">Карта: 8600 1234 5678 9012</div></body>');
    const png = await p2.screenshot({ type: 'png' });
    await ctx2.close();

    let runBody = null;
    await page.route(TG_SCRIPT, (r) => r.fulfill({ contentType: 'application/javascript', body: stub('query_id=AAE&user=%7B%22id%22%3A42%7D&hash=x') }));
    await page.route('**/api/tg/auth', (r) => r.fulfill({ json: { user: { id: 'u1', name: 'Тест Телеграм', role: 'member' }, csrf: 'csrf-tg' } }));
    await page.route('**/api/agents', (r) => r.fulfill({ json: { agents: [] } }));
    await page.route('**/api/screenshots/policy', (r) => r.fulfill({ json: { enabled: true, requireOcr: true, maxCount: 4 } }));
    await page.route('**/api/runs', (r) => {
      if (r.request().method() !== 'POST') return r.fulfill({ json: { runs: [] } });
      runBody = r.request().postDataJSON();
      return r.fulfill({ json: { run: { id: 'r9', title: 't', task: 't', status: 'planning', mode: 'auto', depth: 'standard', images: [] } } });
    });
    await page.route('**/api/runs/r9', (r) => r.fulfill({ json: { run: { id: 'r9', title: 't', task: 't', status: 'planning', mode: 'auto', depth: 'standard', images: [] }, steps: [], artifacts: [] } }));
    await page.route('**/api/runs/r9/events', (r) => r.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: 'retry: 60000\n\nevent: sync\ndata: {}\n\n' }));
    await page.goto('/tg/#new');
    await page.locator('#task-text').fill('Проверь экран профиля: тексты и порядок полей');
    await page.locator('input[type=file]').setInputFiles({ name: 'p.png', mimeType: 'image/png', buffer: png });
    const dlg = page.getByRole('dialog', { name: 'Закрасьте персональные данные' });
    await expect(dlg.locator('.shots-status')).toContainText('Закрашено автоматически', { timeout: 90_000 });
    await dlg.getByLabel('Я проверил: персональных данных на скриншоте не осталось').check();
    await dlg.getByRole('button', { name: 'Прикрепить' }).click();
    await expect(page.locator('.shots-thumb')).toHaveCount(1);
    await page.getByRole('button', { name: 'Отправить JARVIS' }).click();
    await expect.poll(() => runBody).not.toBeNull();
    expect(runBody.images).toHaveLength(1);
    expect(runBody.images[0].redaction).toMatchObject({ ocr: 'ok', confirmed: true });
    expect(runBody.images[0].redaction.auto).toBeGreaterThanOrEqual(2);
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
    // telegram.org разрешён только Mini App; 'wasm-unsafe-eval' — только компиляция WebAssembly (распознавание скриншотов)
    expect(scriptSrc).toBe("script-src 'self' 'wasm-unsafe-eval'");
    const tokens = scriptSrc.split(/\s+/);
    expect(tokens).not.toContain("'unsafe-inline'");
    expect(tokens).not.toContain("'unsafe-eval'");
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
