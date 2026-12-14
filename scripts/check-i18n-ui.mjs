// Real Chromium against a disposable Mock API. Never touches a DSH profile.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const server = spawn(process.execPath, ['scripts/ui-harness.mjs'], {
  env: { ...process.env, MCP_CONNECTOR_UI_PORT: '0', MCP_CONNECTOR_UI_CATALOG_PATH: '' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let browser;
try {
  const base = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('Harness timeout')), 15000);
    server.once('exit', () => { clearTimeout(timeout); reject(Error('Harness exited')); });
    server.stdout.on('data', data => {
      const match = data.toString().match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) { clearTimeout(timeout); resolve(match[0]); }
    });
  });
  browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}) });
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  await page.request.post(base + '/mcp-connector/api', { data: { method: 'connect', params: { connectorId: 'qcc-company' } } });
  await page.goto(base);
  const frame = page.frameLocator('iframe');
  await frame.locator('.card').first().waitFor();
  assert.equal(await frame.locator('#tab-market').innerText(), '市场');
  // In the mock, navigating a task must not launch a draft or request any business tool.
  await frame.locator('[data-qcc-pick="P01"]').click();
  await frame.locator('.qcc-recipe[data-scenario="P01"][open]').waitFor();
  await frame.locator('.qcc-recipe[data-scenario="P02"] summary').click();
  assert.equal(await frame.locator('.qcc-recipe[open]').count(), 1);
  await frame.locator('#detail-try-btn').click();
  await frame.locator('#prompt-company').fill('示例甲公司');
  assert.match(await frame.locator('#scenario-preview').innerText(), /股东/);
  assert.equal(await page.locator('#mock-draft').isVisible(), false);
  await frame.locator('#modalMask').click({ position: { x: 2, y: 80 } });
  await frame.locator('#detail-close').click();
  await frame.locator('[data-qcc-all]').click();
  await frame.locator('[data-qcc-filter="qcc-document"]').click();
  assert.equal(await frame.locator('[data-qcc-pick]').count(), 3);
  await frame.locator('[data-qcc-clear]').click();
  assert.equal(await frame.locator('[data-qcc-pick]').count(), 37);
  await frame.locator('#tab-market').click();
  await frame.locator('.card').first().waitFor();
  await frame.getByRole('button', { name: 'English', exact: true }).waitFor();
  await frame.locator('[data-locale="en"]').focus();
  await page.keyboard.press('Enter');
  await frame.locator('#tab-market').filter({ hasText: 'Market' }).waitFor();
  assert.equal(await frame.locator('html').getAttribute('lang'), 'en');
  assert.equal(await frame.locator('#tab-scenarios').innerText(), 'QCC scenarios');
  const rail = frame.locator('.category-chips');
  // Let a smooth scroll finish before deciding whether another click is needed.
  const scrollCategories = async button => {
    await rail.evaluate(el => {
      el.scrollFinished = new Promise(resolve => {
        el.addEventListener('scrollend', () => resolve(true), { once: true });
        setTimeout(() => resolve(false), 1500);
      });
    });
    await button.click();
    await rail.evaluate(el => el.scrollFinished);
  };
  const nextCategory = frame.getByRole('button', {name: 'Show more categories', exact: true});
  const previousCategory = frame.getByRole('button', {name: 'Show previous categories', exact: true});
  await nextCategory.waitFor();
  assert.equal(await previousCategory.isDisabled(), true);
  assert.ok(await frame.locator('html').evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'English categories must not widen the page');
  for (let step = 0; step < 12 && await nextCategory.isEnabled(); step++) {
    await scrollCategories(nextCategory);
  }
  assert.equal(await nextCategory.isDisabled(), true, 'end of category rail');
  assert.ok(await rail.evaluate(el => el.scrollLeft > 0));
  await frame.locator('[data-category-filter]').last().click();
  assert.equal(await frame.locator('[data-category-filter]').last().getAttribute('aria-pressed'), 'true');
  for (let step = 0; step < 12 && await previousCategory.isEnabled(); step++) {
    await scrollCategories(previousCategory);
  }
  assert.equal(await previousCategory.isDisabled(), true, 'return to start');
  await frame.locator('[data-category-filter=""]').click();
  await page.screenshot({path: '/tmp/mcp-category-arrows-en.png'});
  assert.equal(await frame.locator('[data-locale="en"]').getAttribute('aria-pressed'), 'true');
  // Reopening without uiLocale remembers an explicit choice.
  await page.goto(base);
  await frame.locator('#tab-market').filter({ hasText: 'Market' }).waitFor();
  await page.screenshot({ path: '/tmp/mcp-i18n-en.png' });
  await frame.locator('[data-view="installed"]').click();
  await frame.getByRole('button', { name: 'Local connection statistics', exact: true }).click();
  await frame.locator('#modal').filter({ hasText: 'Current profile only' }).waitFor();
  await frame.locator('#modalMask').click({ position: { x: 2, y: 80 } });
  await frame.locator('#first-use').click();
  await frame.getByRole('button', { name: 'Generate a safe connection template', exact: true }).click();
  await frame.getByRole('button', { name: 'Generate safe preview', exact: true }).waitFor();
  await frame.getByRole('button', { name: 'Generate safe preview', exact: true }).click();
  await frame.getByRole('button', { name: 'Copy JSON', exact: true }).waitFor();
  // A modal intentionally covers the toolbar. Exercise the defensive handler
  // programmatically, rather than claiming a user can click through its mask.
  await frame.locator('[data-locale="zh-CN"]').dispatchEvent('click');
  await frame.locator('#confirmMask.show').waitFor();
  await frame.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(await frame.locator('[data-locale="en"]').getAttribute('aria-pressed'), 'true');
  await frame.locator('#modalMask').click({ position: { x: 2, y: 80 } });
  await frame.locator('#first-use').click();
  await frame.getByRole('button', { name: 'Write about your experience', exact: true }).click();
  await frame.getByRole('button', { name: 'Generate preview', exact: true }).waitFor();
  await frame.locator('#modalMask').click({ position: { x: 2, y: 80 } });
  await frame.locator('[data-locale="zh-CN"]').click();
  await frame.locator('#tab-market').filter({ hasText: '市场' }).waitFor();
  await page.goto(base);
  await frame.locator('#tab-market').filter({ hasText: '市场' }).waitFor();
  const tabsBox = await frame.locator('#tabs').boundingBox();
  const refreshBox = await frame.locator('#refresh').boundingBox();
  assert.ok(Math.abs(tabsBox.y - refreshBox.y) < 12, 'refresh must share the desktop toolbar row');
  assert.ok(await frame.locator('header').evaluate(el => el.clientHeight < 130), 'compact desktop header');
  await page.screenshot({ path: '/tmp/mcp-compact-zh.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await frame.locator('html').evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'mobile categories must not widen the page');
  await frame.locator('[data-category-direction="1"]').waitFor();
  assert.equal(await frame.locator('[data-locale="en"]').isVisible(), true);
  await page.screenshot({ path: '/tmp/mcp-i18n-zh-mobile.png' });
  assert.deepEqual(errors, []);
  console.log('PASS: Chinese/English switching, statistics, safe template, sharing, unsaved-edit confirmation; real browser / Mock API only.');
} finally {
  await browser?.close();
  server.kill();
}
