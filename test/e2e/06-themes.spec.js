'use strict';
// 6. Темы «Звёздные войны», «Железный человек», «Офис»: применение, сохранение после перезагрузки,
// отсутствие ошибок консоли, вёрстка 1440×900 и 390×844 (скриншоты — в test-results/…),
// звук (переключатель сохраняется; звуки переходов играют только при включённом звуке),
// prefers-reduced-motion (нет «загрузки систем», анимаций и view transitions).
const {
  test, expect, ADMIN, gate, adminApi, createRunApi, waitRunStatus, approveApi, loginInPage, newContextWithIp, watchConsole,
} = require('./helpers');

const THEMES = [
  { id: 'starwars', logo: 'AGENT STUDIO', jarvis: 'Магистр Совета', label: 'Звёздные войны' },
  { id: 'ironman', logo: 'STARK · AGENT OS', jarvis: 'J.A.R.V.I.S.', label: 'Железный человек' },
  { id: 'office', logo: 'Agent Studio', jarvis: 'Менеджер проекта', label: 'Офис' },
];
const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

/** Простые проверки «вёрстка не сломана»: нет горизонтальной прокрутки, ключевые элементы на экране и не перекрыты. */
async function layoutProblems(page) {
  return page.evaluate(() => {
    const probs = [];
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const sw = document.documentElement.scrollWidth;
    if (sw > vw + 1) probs.push(`горизонтальная прокрутка страницы: ${sw} > ${vw}`);
    for (const sel of ['#send-btn', '#dock-input', '.switcher', '.tb-t', '#topbar .hbtn[data-action="archive"]']) {
      const el = document.querySelector(sel);
      if (!el) { probs.push(`нет элемента ${sel}`); continue; }
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) probs.push(`${sel}: нулевой размер`);
      if (r.left < -1 || r.right > vw + 1 || r.top < -1 || r.bottom > vh + 1) probs.push(`${sel}: за пределами экрана (${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.right)},${Math.round(r.bottom)})`);
    }
    const centerHit = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return;
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (!hit || !(hit === el || el.contains(hit))) probs.push(`${sel} перекрыт элементом ${hit ? hit.tagName + '.' + hit.className : '—'}`);
    };
    centerHit('#send-btn');
    centerHit('#dock-input');
    // Переключатель тем (fixed) не должен заслонять кнопки верхней панели
    const s = document.querySelector('.switcher').getBoundingClientRect();
    document.querySelectorAll('#topbar .hbtn, #topbar .tb-t').forEach((b) => {
      const r = b.getBoundingClientRect();
      if (r.width && !(r.right <= s.left || r.left >= s.right || r.bottom <= s.top || r.top >= s.bottom)) probs.push(`переключатель тем перекрывает ${b.dataset.action || b.className}`);
    });
    return probs;
  });
}

test.describe('Темы, звук, анимации', () => {
  let runId;
  test.beforeAll(async ({ playwright }) => {
    const admin = await adminApi(playwright);
    const run = await createRunApi(admin, 'Темы: экран переводов P2P с картой на карту', { depth: 'quick' });
    await waitRunStatus(admin, run.id, 'awaiting_approval');
    await approveApi(admin, run.id);
    await waitRunStatus(admin, run.id, 'done');
    runId = run.id;
    await admin.dispose();
  });

  test('три темы: применение, сохранение после перезагрузки, без ошибок консоли, вёрстка 1440×900 и 390×844', async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    const errors = watchConsole(page);
    await page.setViewportSize(VIEWPORTS[0]);
    await loginInPage(page, ADMIN, `#run=${runId}`);
    await expect(page.locator('.pkg-title')).toBeVisible();

    for (const th of THEMES) {
      await page.locator(`.sw-btn[data-theme="${th.id}"]`).click();
      await expect(page.locator('body')).toHaveAttribute('data-theme', th.id);
      await expect(page.locator(`.sw-btn[data-theme="${th.id}"]`)).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('.sw-btn[aria-pressed="true"]')).toHaveCount(1);
      await expect(page.locator('.sidebar .logo-t')).toHaveText(th.logo);
      await expect(page.locator('.sidebar .agent[data-id="jarvis"] .agent-n')).toHaveText(th.jarvis);
      expect(await page.evaluate(() => localStorage.getItem('studio:theme'))).toBe(th.id);

      await page.reload();
      await expect(page.locator('body')).toHaveAttribute('data-theme', th.id);
      await expect(page.locator(`.sw-btn[data-theme="${th.id}"]`)).toHaveClass(/active/);
      await expect(page.locator('.sidebar .logo-t')).toHaveText(th.logo);
      await expect(page.locator('.pkg-title')).toBeVisible();
      // «Офис» без фоновой сцены чата, у остальных — своя
      await expect(page.locator('#chat .chatbg')).toHaveCount(th.id === 'office' ? 0 : 1);

      for (const vp of VIEWPORTS) {
        await page.setViewportSize(vp);
        await expect(page.locator('#send-btn')).toBeVisible();
        expect(await layoutProblems(page), `${th.label} ${vp.width}×${vp.height}`).toEqual([]);
        const file = testInfo.outputPath(`theme-${th.id}-${vp.width}x${vp.height}.png`);
        await page.screenshot({ path: file });
        await testInfo.attach(`${th.label} ${vp.width}×${vp.height}`, { path: file, contentType: 'image/png' });
      }
      await page.setViewportSize(VIEWPORTS[0]);
    }
    // Тема применяется и на экране входа
    await page.context().clearCookies();
    await page.goto('/#login');
    await page.reload(); // смена только hash не перезагружает SPA
    await expect(page.getByRole('heading', { name: 'Вход в студию' })).toBeVisible();
    await expect(page.locator('body')).toHaveAttribute('data-theme', 'office');
    await expect(page.locator('.auth-brand .logo-t')).toHaveText('Agent Studio');
    expect(errors).toEqual([]);
  });

  test('быстрые переключения тем и экранов: пропущенные view transitions не дают ошибок JS', async ({ page }) => {
    const errors = watchConsole(page);
    await loginInPage(page, ADMIN);
    for (let i = 0; i < 3; i++) {
      // Клик за кликом, не дожидаясь окончания перехода, — следующий переход отменяет предыдущий
      await page.evaluate(() => ['starwars', 'office', 'ironman'].forEach((t) => document.querySelector(`.sw-btn[data-theme="${t}"]`).click()));
      await page.evaluate(() => { location.hash = '#profile'; setTimeout(() => { location.hash = '#studio'; }, 30); setTimeout(() => { location.hash = '#cabinet/users'; }, 60); });
      await expect(page.getByRole('heading', { name: 'Кабинет администратора' })).toBeVisible();
      await page.evaluate(() => { location.hash = '#studio'; setTimeout(() => { location.hash = '#profile'; }, 30); });
      await expect(page.getByRole('heading', { name: 'Профиль' })).toBeVisible();
    }
    await expect(page.locator('body')).toHaveAttribute('data-theme', 'ironman');
    // дать завершиться последним переходам (их отклонения приходят асинхронно)
    await page.waitForFunction(() => !document.getAnimations().some((a) => String(a.effect?.pseudoElement || '').startsWith('::view-transition')));
    expect(errors).toEqual([]);
  });

  test('звук: переключатель сохраняется после перезагрузки; звуки переходов только при включённом звуке', async ({ page }) => {
    const errors = watchConsole(page);
    await page.addInitScript(() => {
      window.__osc = 0;
      const AC = window.AudioContext;
      if (AC) {
        const orig = AC.prototype.createOscillator;
        AC.prototype.createOscillator = function (...a) { window.__osc += 1; return orig.apply(this, a); };
      }
    });
    await loginInPage(page, ADMIN);
    const s = page.locator('#soundToggle');
    await expect(s).toHaveAttribute('aria-pressed', 'true');
    await expect(s).toHaveText('🔊');
    // Включённый звук: переключение темы и фокуса агента играют звук
    await page.locator('.sw-btn[data-theme="starwars"]').click();
    await page.locator('.sw-btn[data-theme="ironman"]').click();
    await page.locator('.sidebar .agent[data-id="ba"]').click();
    await expect.poll(() => page.evaluate(() => window.__osc)).toBeGreaterThan(0);

    await s.click();
    await expect(s).toHaveText('🔇');
    await expect(s).toHaveAttribute('aria-pressed', 'false');
    await expect(s).toHaveAttribute('aria-label', 'Звук выключен — включить');
    await expect(s).toHaveClass(/off/);
    expect(await page.evaluate(() => localStorage.getItem('studio:sound'))).toBe('0');

    await page.reload();
    await expect(s).toHaveText('🔇');
    await expect(s).toHaveAttribute('aria-pressed', 'false');
    // Выключенный звук: переходы без звуков
    await page.evaluate(() => { window.__osc = 0; });
    await page.locator('.sw-btn[data-theme="office"]').click();
    await page.locator('.sidebar .agent[data-id="sa"]').click();
    await page.locator('.sidebar .agent[data-id="all"]').click();
    await expect(page.locator('body')).toHaveAttribute('data-theme', 'office');
    expect(await page.evaluate(() => window.__osc)).toBe(0);

    await s.click();
    await expect(s).toHaveText('🔊');
    expect(await page.evaluate(() => localStorage.getItem('studio:sound'))).toBe('1');
    await page.reload();
    await expect(s).toHaveAttribute('aria-pressed', 'true');
    expect(errors).toEqual([]);
  });

  test('prefers-reduced-motion: без «загрузки систем», анимаций и view transitions; без него — с ними', async ({ browser }) => {
    async function inspect(page) {
      await page.locator('.sw-btn[data-theme="starwars"]').click();
      await expect(page.locator('body')).toHaveAttribute('data-theme', 'starwars');
      return page.evaluate(() => ({
        boot: window.__boot ?? null,
        vt: document.documentElement.dataset.vtDir || null,
        pip: getComputedStyle(document.querySelector('.sidebar .st.live')).animationName,
        av: getComputedStyle(document.querySelector('.sidebar .av')).animationName,
        btn: getComputedStyle(document.querySelector('.sw-btn')).transitionDuration,
      }));
    }
    // reduce: вход через форму (иначе не проверить оверлей «загрузка систем»)
    const ctx = await newContextWithIp(browser, { reducedMotion: 'reduce' });
    const page = await ctx.newPage();
    const errors = watchConsole(page);
    await page.goto('/#login');
    await page.evaluate(() => {
      window.__boot = 0;
      new MutationObserver((ms) => ms.forEach((m) => m.addedNodes.forEach((n) => {
        if (n.classList && n.classList.contains('boot')) window.__boot += 1;
      }))).observe(document.body, { childList: true });
    });
    const form = page.locator('#login-form');
    await form.locator('input[name=email]').fill(ADMIN.email);
    await form.locator('input[name=password]').fill(ADMIN.password);
    await gate('login');
    await form.getByRole('button', { name: 'Войти' }).click();
    await expect(page.locator('#send-btn')).toBeVisible();
    const reduced = await inspect(page);
    expect(reduced.boot, 'оверлей «загрузка систем»').toBe(0);
    expect(reduced.vt, 'view transition при смене темы').toBeNull();
    expect(reduced.pip).toBe('none');
    expect(reduced.av).toBe('none');
    expect(reduced.btn).toBe('0s');
    // та же страница без reduce: анимации на месте (оверлей при входе по форме проверяет 01-auth)
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.locator('.sw-btn[data-theme="office"]').click();
    const normal = await inspect(page);
    expect(normal.vt).toBe('theme');
    expect(normal.pip).toBe('pulse');
    expect(normal.av).toContain('holoFlicker');
    expect(normal.btn).not.toBe('0s');
    await ctx.close();
    expect(errors).toEqual([]);
  });
});
