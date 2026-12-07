'use strict';
// 11. Скриншоты к задаче: распознавание текста в браузере (настоящий tesseract.js с нашего сервера,
// строгий CSP), автозакраска карты/телефона/ФИО, ручная закраска, подтверждение, отправка только
// закрашенной копии, показ в прогоне. Проверка пикселями: на отправленной копии в местах
// персональных данных — чёрный, в остальных местах — исходное изображение.
const {
  test, expect, ADMIN, ensureAdmin, adminApi, loginInPage, watchConsole, sendTask,
} = require('./helpers');

// Синтетический «экран банка»: крупный текст, известные координаты строк
const SCREEN = `<!doctype html><html><head><meta charset="utf-8"><style>
  body{margin:0;background:#fff;font:28px/1.4 Arial,Helvetica,sans-serif;color:#111;width:900px}
  .row{padding:18px 32px;border-bottom:1px solid #ddd}
  b{font-weight:600}
</style></head><body>
  <div class="row" id="title"><b>Перевод выполнен</b></div>
  <div class="row" id="name">Получатель: <span id="v-name">Каримов Азиз Рустамович</span></div>
  <div class="row" id="card">Карта получателя: <span id="v-card">8600 1234 5678 9012</span></div>
  <div class="row" id="phone">Телефон: <span id="v-phone">+998 90 123 45 67</span></div>
  <div class="row" id="sum">Сумма: <span id="v-sum">150 000 сум</span></div>
  <div class="row" id="note">Комиссия: <span id="v-fee">0 сум</span></div>
</body></html>`;

async function makeScreenshot(browser) {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 560 }, deviceScaleFactor: 1 });
  const p = await ctx.newPage();
  await p.setContent(SCREEN);
  const boxes = {};
  for (const id of ['v-name', 'v-card', 'v-phone', 'v-sum', 'v-fee', 'title']) boxes[id] = await p.locator('#' + id).boundingBox();
  const png = await p.screenshot({ type: 'png' });
  await ctx.close();
  return { png, boxes, width: 900, height: 560 };
}

/** Доля чёрных пикселей в полосе глифов (без межстрочного интервала) прямоугольника отправленной копии. */
async function blackShare(page, b64, mediaType, box) {
  const r = { x: box.x, y: box.y + box.height * 0.22, width: box.width, height: box.height * 0.56 };
  return page.evaluate(async ({ b64, mediaType, r }) => {
    const img = new Image();
    img.src = `data:${mediaType};base64,${b64}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    const d = g.getImageData(Math.round(r.x), Math.round(r.y), Math.max(1, Math.round(r.width)), Math.max(1, Math.round(r.height))).data;
    let black = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] < 24 && d[i + 1] < 24 && d[i + 2] < 24) black++;
    return black / (d.length / 4);
  }, { b64, mediaType, r });
}

test.describe('Скриншоты к задаче', () => {
  test.beforeAll(async ({ playwright }) => { await ensureAdmin(playwright); });

  test('автопоиск закрашивает карту, телефон и ФИО; ручная закраска; уходит только закрашенная копия', async ({ page, browser }) => {
    test.setTimeout(150_000);
    const errors = watchConsole(page);
    const shot = await makeScreenshot(browser);
    await loginInPage(page, ADMIN);

    await page.locator('#shot-input').setInputFiles({ name: 'screen.png', mimeType: 'image/png', buffer: shot.png });
    const dlg = page.getByRole('dialog', { name: 'Закрасьте персональные данные' });
    await expect(dlg).toBeVisible();
    const ok = dlg.getByRole('button', { name: 'Прикрепить' });
    await expect(ok).toBeDisabled();
    // Распознавание: первый запуск загружает движок и модели с нашего сервера
    await expect(dlg.locator('.shots-status')).toContainText('Закрашено автоматически', { timeout: 90_000 });
    const status = await dlg.locator('.shots-status').textContent();
    expect(status).toContain('номер карты');
    expect(status).toContain('телефон');
    expect(status).toContain('ФИО');

    // Ручная закраска суммы: протянуть по строке «Сумма» на холсте
    const canvas = dlg.locator('canvas.shots-canvas');
    const cb = await canvas.boundingBox();
    const k = cb.width / shot.width; // экран → холст (холст в натуральном размере 900 px)
    const s = shot.boxes['v-sum'];
    await page.mouse.move(cb.x + (s.x - 6) * k, cb.y + (s.y - 4) * k);
    await page.mouse.down();
    await page.mouse.move(cb.x + (s.x + s.width / 2) * k, cb.y + (s.y + s.height / 2) * k, { steps: 4 });
    await page.mouse.move(cb.x + (s.x + s.width + 6) * k, cb.y + (s.y + s.height + 4) * k, { steps: 4 });
    await page.mouse.up();

    // Без подтверждения прикрепить нельзя
    await expect(ok).toBeDisabled();
    await dlg.getByLabel('Я проверил: персональных данных на скриншоте не осталось').check();
    await expect(ok).toBeEnabled();
    await ok.click();
    await expect(dlg).toHaveCount(0);
    await expect(page.locator('#dock-shots .shots-thumb')).toHaveCount(1);

    const { body, run } = await sendTask(page, 'Разбери экран успешного перевода: что улучшить в тексте и структуре');
    expect(Array.isArray(body.images)).toBeTruthy();
    expect(body.images).toHaveLength(1);
    const im = body.images[0];
    expect(['image/png', 'image/jpeg']).toContain(im.mediaType);
    expect(im.redaction).toMatchObject({ ocr: 'ok', confirmed: true, manual: 1 });
    expect(im.redaction.auto).toBeGreaterThanOrEqual(3);
    // исходный файл не отправлялся: в теле нет его байтов
    expect(im.data).not.toBe(shot.png.toString('base64'));

    // Пиксели: персональные данные — чёрные, заголовок и комиссия — нет
    for (const id of ['v-name', 'v-card', 'v-phone', 'v-sum']) {
      const share = await blackShare(page, im.data, im.mediaType, shot.boxes[id]);
      expect(share, `закрашено: ${id}`).toBeGreaterThan(0.95);
    }
    for (const id of ['title', 'v-fee']) {
      const share = await blackShare(page, im.data, im.mediaType, shot.boxes[id]);
      expect(share, `не закрашено: ${id}`).toBeLessThan(0.5);
    }

    // В прогоне: миниатюра, изображение отдаётся только через API прогона
    await expect(page.locator('.msg.me .shots-thumb img')).toHaveCount(1);
    const detail = await (await page.request.get(`/api/runs/${run.id}`)).json();
    expect(detail.run.images).toEqual([expect.objectContaining({ idx: 1, width: 900, height: 560 })]);
    const res = await page.request.get(`/api/runs/${run.id}/images/1`);
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toBe(im.mediaType);
    expect(res.headers()['cache-control']).toContain('no-store');
    expect((await page.request.get(`/api/runs/${run.id}/images/2`)).status()).toBe(404);
    expect(errors, 'ошибки консоли (в том числе CSP)').toEqual([]);
  });

  test('«Закрасить весь текст» одним действием и отмена его; после выхода прикреплённое забыто', async ({ page, browser }) => {
    test.setTimeout(150_000);
    const errors = watchConsole(page);
    const shot = await makeScreenshot(browser);
    await loginInPage(page, ADMIN);
    await page.locator('#shot-input').setInputFiles({ name: 'screen.png', mimeType: 'image/png', buffer: shot.png });
    const dlg = page.getByRole('dialog', { name: 'Закрасьте персональные данные' });
    await expect(dlg.locator('.shots-status')).toContainText('Закрашено автоматически', { timeout: 90_000 });
    // остальная страница недоступна, пока открыт редактор
    expect(await page.evaluate(() => document.querySelector('#root').inert)).toBe(true);
    const undo = dlg.getByRole('button', { name: '↶ Отменить действие' });
    await expect(undo).toBeDisabled();
    await dlg.getByRole('button', { name: '▇ Закрасить весь текст' }).click();
    await expect(undo).toBeEnabled();
    await dlg.getByRole('button', { name: '🔍 Увеличить' }).click();
    await expect(dlg.getByRole('button', { name: '✋ Двигать' })).toBeVisible();
    await dlg.getByRole('button', { name: '🔍 Уменьшить' }).click();
    await dlg.getByLabel('Я проверил: персональных данных на скриншоте не осталось').check();
    await dlg.getByRole('button', { name: 'Прикрепить' }).click();
    await expect(page.locator('#dock-shots .shots-thumb')).toHaveCount(1);
    expect(await page.evaluate(() => document.querySelector('#root').inert)).toBe(false);
    // весь текст — чёрный, включая сумму и комиссию (автопоиск их не трогает)
    // миниатюра — та самая копия, что уйдёт на сервер (blob: того же источника); CSP не пускает fetch(blob:)
    const b64 = await page.locator('#dock-shots .shots-thumb img').evaluate(async (img) => {
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0);
      return c.toDataURL('image/png').split(',')[1];
    });
    for (const id of ['v-fee', 'v-sum']) {
      expect(await blackShare(page, b64, 'image/png', shot.boxes[id]), `закрашено: ${id}`).toBeGreaterThan(0.95);
    }
    // выход: прикреплённый скриншот не остаётся для следующего пользователя
    await page.goto('/#profile');
    await page.getByRole('button', { name: 'Выйти', exact: true }).click();
    await expect(page).toHaveURL(/#login/);
    await loginInPage(page, ADMIN);
    await expect(page.locator('#dock-shots .shots-thumb')).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test('выход в другой вкладке во время проверки: редактор закрыт, следующий файл не открывается', async ({ page, browser }) => {
    test.setTimeout(120_000);
    const shot = await makeScreenshot(browser);
    await loginInPage(page, ADMIN);
    await page.locator('#shot-input').setInputFiles([
      { name: 'a.png', mimeType: 'image/png', buffer: shot.png },
      { name: 'b.png', mimeType: 'image/png', buffer: shot.png },
    ]);
    const dlg = page.getByRole('dialog', { name: 'Закрасьте персональные данные' });
    await expect(dlg).toBeVisible();
    const other = await page.context().newPage();
    await other.goto('/#profile');
    await other.getByRole('button', { name: 'Выйти', exact: true }).click();
    await expect(other).toHaveURL(/#login/);
    await expect(page).toHaveURL(/#login/);
    await expect(dlg).toHaveCount(0);
    await page.waitForTimeout(1500); // второй файл не должен открыться поверх экрана входа
    await expect(dlg).toHaveCount(0);
    expect(await page.evaluate(() => document.querySelector('#root').inert)).toBe(false);
    await other.close();
  });

  test('администратор выключил скриншоты — скрепки нет, сервер отклоняет; включил — снова есть', async ({ page, playwright }) => {
    const admin = await adminApi(playwright);
    const base = (await admin.get('/api/admin/settings')).json;
    try {
      await admin.put('/api/admin/settings', { ...base, screenshotsEnabled: false }, { stepup: true });
      await loginInPage(page, ADMIN);
      await expect(page.locator('#shot-btn')).toBeHidden();
      const r = await admin.post('/api/runs', { task: 'Скриншоты выключены', mode: 'auto', images: [{ mediaType: 'image/png', data: 'AAAA', redaction: { confirmed: true, ocr: 'ok' } }] }, { expectOk: false });
      expect(r.status).toBe(403);
    } finally {
      await admin.put('/api/admin/settings', { ...base, screenshotsEnabled: true, screenshotsRequireOcr: true }, { stepup: true });
    }
    await page.reload();
    await expect(page.locator('#shot-btn')).toBeVisible();
  });

  test('отмена редактора ничего не прикрепляет; без входа изображение прогона недоступно', async ({ page, browser, playwright }) => {
    test.setTimeout(120_000);
    const shot = await makeScreenshot(browser);
    await loginInPage(page, ADMIN);
    await page.locator('#shot-input').setInputFiles({ name: 'screen.png', mimeType: 'image/png', buffer: shot.png });
    const dlg = page.getByRole('dialog', { name: 'Закрасьте персональные данные' });
    await expect(dlg).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dlg).toHaveCount(0);
    await expect(page.locator('#dock-shots .shots-thumb')).toHaveCount(0);

    const anon = await playwright.request.newContext({ baseURL: 'http://localhost:3210' });
    expect((await anon.get('/api/runs/00000000-0000-0000-0000-000000000000/images/1')).status()).toBe(401);
    await anon.dispose();
  });
});
