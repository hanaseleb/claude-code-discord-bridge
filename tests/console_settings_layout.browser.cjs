// The Settings menu reads as headed sections of plain rows: no row is boxed while its neighbours are not,
// and no two rows touch (the development preview and social destinations once did).
// Run: NODE_PATH=<dir with playwright> node --test tests/console_settings_layout.browser.cjs
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {launchBrowser} = require('./console_browser.cjs');
const {routeConsole} = require('./console_static.cjs');

const HEADS = {ja: ['AI', '通知', '表示と操作', '機能とアカウント'], en: ['AI', 'Notifications', 'Display and keys', 'Features and account']};
for (const [fluent, width, lang] of [[false, 390, 'ja'], [true, 390, 'en'], [false, 1440, 'en'], [true, 1440, 'ja']]) {
  {
    test(`Settings rows share one look at ${width}px (fluent ${fluent}, ${lang})`, {timeout: 60000}, async (t) => {
      const browser = await launchBrowser(t, process.env.CONSOLE_TEST_CHROMIUM);
      const page = await browser.newPage({viewport: {width, height: 1600}, locale: lang === 'en' ? 'en-US' : 'ja-JP'});
      const json = (route, data) => route.fulfill({contentType: 'application/json', body: JSON.stringify(data)});
      await routeConsole(page, async (route, {pathname: p}) => {
        if (p.endsWith('/preview/fluent')) return json(route, {enabled: fluent, store: true});
        // Every row the menu can show, so the check covers what a configured Console draws.
        if (p.endsWith('/board')) return json(route, {items: [], slots: {running: 2, max: 3}, places: [], pages: []});
        if (p.endsWith('/defaults/parent-mode')) return json(route, {enabled: true, max_children: 5, max_children_limit: 50});
        if (p.endsWith('/defaults/completion-followup')) return json(route, {enabled: true, backends: []});
        if (p.endsWith('/defaults')) return json(route, {backend: 'claude', model: 'opus', effort: 'high'});
        if (p.endsWith('/switches')) return json(route, {groups: [{slug: 'd', title: 'D', description: '', updated_at: '',
          switches: [{id: 'a', label: 'A', description: '', default: true, value: true, set: false, changed_at: '', changed_by: ''}]}]});
        if (p.endsWith('/workspace')) return json(route, {available: true, entries: []});
        return json(route, {});
      });
      await page.goto('http://console.test/' + (lang === 'en' ? '?lang=en' : ''));
      await page.locator('#nav-settings-toggle').waitFor({state: 'attached'});
      if (width < 640) await page.locator('#nav-toggle').click();
      await page.locator('#nav-settings-toggle').click();
      await page.locator('.nav-devpreview-btn').waitFor();
      await page.locator('.nav-followup').waitFor();
      await page.locator('.nav-switch').waitFor();
      const rows = await page.evaluate(() => [...document.querySelectorAll('#nav-settings-body > *')].map((e) => {
        const box = e.matches('button, .btn') ? e : e.querySelector(':scope > button') || e;
        const r = e.getBoundingClientRect();
        return {head: e.classList.contains('nav-settings-head'), text: e.innerText.trim().split('\n')[0],
          top: r.top, bottom: r.bottom, border: getComputedStyle(box).borderTopStyle};
      }));
      assert.deepEqual(rows.filter((r) => r.head).map((r) => r.text), HEADS[lang]);
      for (const r of rows) assert.equal(r.border, 'none', `${r.text} is boxed`);
      for (let i = 1; i < rows.length; i++) assert.ok(rows[i].top > rows[i - 1].bottom, `${rows[i - 1].text} touches ${rows[i].text}`);
      // The −/+ stay on the running-limit row.
      const [text, steps] = await Promise.all(['.nav-settings-body .slots-text', '.nav-settings-body .slots-steps'].map((q) => page.locator(q).boundingBox()));
      assert.ok(steps.y < text.y + text.height, 'the −/+ fell below the running limit');
      const box = await page.locator('#single-key').boundingBox();
      assert.ok(box.width <= 24, `checkbox is ${box.width}px wide`);
    });
  }
}

// Opening Settings makes the menu scroll. Where a scrollbar takes room (Windows), the menu's rows
// must not get narrower when it appears.
for (const fluent of [false, true]) {
  test(`opening Settings keeps the menu rows' width with visible scrollbars (fluent ${fluent})`, {timeout: 60000}, async (t) => {
    const browser = await launchBrowser(t, process.env.CONSOLE_TEST_CHROMIUM, {scrollbars: true});
    const page = await browser.newPage({viewport: {width: 1440, height: 800}, locale: 'ja-JP'});
    const json = (route, data) => route.fulfill({contentType: 'application/json', body: JSON.stringify(data)});
    await routeConsole(page, async (route, {pathname: p}) => {
      if (p.endsWith('/preview/fluent')) return json(route, {enabled: fluent, store: true});
      if (p.endsWith('/board')) return json(route, {items: [], slots: {running: 2, max: 3}, places: [], pages: []});
      return json(route, {});
    });
    await page.goto('http://console.test/');
    await page.locator('#nav-settings-toggle').waitFor();
    const measure = () => page.evaluate(() => {
      const nav = document.getElementById('nav');
      const name = nav.querySelector('.brand-name');
      return {inner: nav.clientWidth, row: document.getElementById('nav-settings-toggle').getBoundingClientRect().width,
        scrolls: nav.scrollHeight > nav.clientHeight, nameCut: name.scrollWidth > name.clientWidth};
    });
    const before = await measure();
    await page.locator('#nav-settings-toggle').click();
    await page.locator('#nav-settings-body').waitFor();
    const after = await measure();
    assert.ok(after.scrolls, 'the open Settings menu should overflow for this check to mean anything');
    assert.equal(after.inner, before.inner, 'the menu got narrower when Settings opened');
    assert.equal(after.row, before.row, 'the Settings row got narrower when it opened');
    assert.ok(!before.nameCut && !after.nameCut, 'the product name is cut off beside the scrollbar gutter');
  });
}
