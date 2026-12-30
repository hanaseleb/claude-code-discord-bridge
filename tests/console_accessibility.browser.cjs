// npm install --no-save playwright axe-core && node --test tests/console_accessibility.browser.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { launchBrowser } = require('./console_browser.cjs');
const { routeConsole } = require('./console_static.cjs');
const { visitScreens } = require('../scripts/readme_screenshots.cjs');

// One module per independently reversible change. Run all rules in one pass per fixture.
const fs = require('node:fs');
const checks = fs.readdirSync(__dirname + '/console_a11y')
  .filter(file => file.endsWith('.cjs')).map(file => require('./console_a11y/' + file));
const rules = checks.flatMap(check => check.rules || []);

async function checkScreen(page) {
  const failures = await page.evaluate(async runOnly => {
    const result = await axe.run(document, { runOnly });
    return result.violations.flatMap(rule =>
      rule.nodes.map(node => [rule.id, node.target, node.failureSummary]));
  }, rules);
  assert.deepEqual(failures, []);
  for (const check of checks) await check.screen?.(page);
}

test('README Focus, Tree and phone pass Console accessibility checks', async t => {
  const browser = await launchBrowser(t, process.env.CONSOLE_TEST_CHROMIUM);
  // The Japanese fixtures translate the English samples in place.
  for (const language of ['en', 'ja']) {
    await visitScreens(browser, language, async (page, name) => {
      await t.test(language + ' ' + name, async () => {
        await page.addScriptTag({ path: require.resolve('axe-core/axe.min.js') });
        await checkScreen(page);
      });
      await t.test(language + ' Fluent ' + name, async () => {
        let enabled = true;
        await page.route('**/preview/fluent', route => route.fulfill({json: {enabled, store: true}}));
        await page.evaluate(() => ConsoleDevPreview.load());
        await page.waitForSelector('html.preview-fluent');
        await page.evaluate(() => document.fonts.ready);
        await checkScreen(page);
        enabled = false;
        await page.evaluate(() => ConsoleDevPreview.load());
        await page.unroute('**/preview/fluent');
      });
      if (name === 'console-focus.png') {
        await t.test(language + ' selected automatic candidate', async () => {
          await page.evaluate(() => { closeItem(); setView('candidate'); });
          await page.locator('.row.sel .started-auto').first().waitFor();
          await checkScreen(page);
        });
      }
    });
  }
});

test('pause ignores a late poll and reconnect, resume fetches the latest list', async t => {
  const browser = await launchBrowser(t, process.env.CONSOLE_TEST_CHROMIUM);
  const page = await browser.newPage({ locale: 'en-US' });
  let count = 0;
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await routeConsole(page, async (route, {pathname}) => {
    let data = {};
    if (pathname.endsWith('/board')) {
      const title = 'Task ' + ++count;
      if (count === 2) await held;
      data = { items: [{id:'t1', thread_id:'1', title, status:'waiting', bucket:'me', priority:2}] };
    }
    await route.fulfill({ json: data });
  });
  await page.goto('http://console.test/#me');
  const title = page.locator('.row .title').first();
  await title.waitFor();
  const request = page.waitForRequest(r => new URL(r.url()).pathname.endsWith('/board'));
  const pending = page.evaluate(() => pollBoard());
  await request;
  await page.locator('.nav-settings-toggle').click();
  const pause = page.locator('#list-updates');
  await pause.press('Enter');
  release();
  await pending;
  await page.evaluate(async () => {
    window.dispatchEvent(new Event('console:reconnected'));
    await pollBoard();
  });
  assert.equal(count, 2);
  assert.match(await title.innerText(), /Task 1/);
  await pause.press('Space');
  await page.locator('.row .title', {hasText:'Task 3'}).first().waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'list-updates');
  await page.getByRole('img', {name:'waiting for you'}).first().waitFor();
  const checkbox = page.locator('.row .bulk-check').first();
  await checkbox.press('Space');
  assert.ok(await checkbox.evaluate(n => n.checked && n === document.activeElement));
  await checkbox.press('Space');
  await page.keyboard.press('Tab');
  assert.ok(await title.evaluate(n => n.matches(':focus-visible') && parseFloat(getComputedStyle(n).outlineWidth) >= 2));
  await title.press('Enter');
  await page.locator('#reply').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'msgs');
  await page.keyboard.press('Escape');
  assert.ok(await title.evaluate(n => n === document.activeElement));
  await page.locator('#single-key').uncheck();
  await title.focus();
  await page.keyboard.press('/');
  assert.ok(await title.evaluate(n => n === document.activeElement));
  await page.locator('#single-key').check();
  await title.focus();
  await page.keyboard.press('/');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'filter');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#nav-toggle').press('Enter');
  assert.ok(await pause.evaluate(n => n === document.activeElement));
  await page.locator('#nav-settings-toggle').click();
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'nav-toggle');
  // Settings folded: the first view takes the keyboard instead of the hidden pause control.
  await page.locator('#nav-toggle').press('Enter');
  assert.ok(await page.evaluate(() => document.activeElement === document.querySelector('#nav-views button')));
  await page.keyboard.press('Escape');
});
