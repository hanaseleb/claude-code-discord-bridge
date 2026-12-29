// The Settings menu reads as headed sections of plain rows: no row is boxed while its neighbours are not,
// and no two rows touch (the development preview and social destinations once did).
// Run: NODE_PATH=<dir with playwright> node --test tests/console_settings_layout.browser.cjs
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {launchBrowser} = require('./console_browser.cjs');
const {routeConsole} = require('./console_static.cjs');

for (const fluent of [false, true]) {
  for (const width of [390, 1440]) {
    test(`Settings rows share one look at ${width}px (fluent ${fluent})`, {timeout: 60000}, async (t) => {
      const browser = await launchBrowser(t);
      const page = await browser.newPage({viewport: {width, height: 1600}, locale: 'ja-JP'});
      const json = (route, data) => route.fulfill({contentType: 'application/json', body: JSON.stringify(data)});
      await routeConsole(page, async (route, {pathname: p}) => {
        if (p.endsWith('/preview/fluent')) return json(route, {enabled: fluent, store: true});
        if (p.endsWith('/board')) return json(route, {items: [], slots: {}, places: [], pages: []});
        if (p.endsWith('/workspace')) return json(route, {available: true, entries: []});
        return json(route, {});
      });
      await page.goto('http://console.test/');
      await page.locator('#nav-settings-toggle').waitFor({state: 'attached'});
      if (width < 640) await page.locator('#nav-toggle').click();
      await page.locator('#nav-settings-toggle').click();
      await page.locator('.nav-devpreview-btn').waitFor();
      const rows = await page.evaluate(() => [...document.querySelectorAll('#nav-settings-body > *')].map((e) => {
        const box = e.matches('button, .btn') ? e : e.querySelector(':scope > button') || e;
        const r = e.getBoundingClientRect();
        return {head: e.classList.contains('nav-settings-head'), text: e.innerText.trim().split('\n')[0],
          top: r.top, bottom: r.bottom, border: getComputedStyle(box).borderTopStyle};
      }));
      assert.deepEqual(rows.filter((r) => r.head).map((r) => r.text), ['AI', '通知', '表示と操作', '機能とアカウント']);
      for (const r of rows) assert.equal(r.border, 'none', `${r.text} is boxed`);
      for (let i = 1; i < rows.length; i++) assert.ok(rows[i].top > rows[i - 1].bottom, `${rows[i - 1].text} touches ${rows[i].text}`);
      const box = await page.locator('#single-key').boundingBox();
      assert.ok(box.width <= 24, `checkbox is ${box.width}px wide`);
    });
  }
}
