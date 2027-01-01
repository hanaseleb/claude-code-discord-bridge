const test = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {existsSync} = require('node:fs');
const path = require('node:path');
const {launchBrowser} = require('./console_browser.cjs');
const {routeConsole} = require('./console_static.cjs');

const engines = process.env.CONSOLE_TEST_ALL_ENGINES === '1'
  ? ['chromium', 'firefox', 'webkit'] : ['chromium'];
async function launchEngine(t, engine) {
  if (engine === 'chromium') return launchBrowser(t);
  const browser = await require('playwright')[engine].launch();
  t.after(() => browser.close());
  return browser;
}

const root = path.resolve(__dirname, '..');
const python = path.join(root, '.venv/bin/python');
const py = (...args) => execFileSync(existsSync(python) ? python : 'python3', ['-c', ...args],
  {cwd: root, encoding: 'utf8', env: {...process.env, PYTHONIOENCODING: 'utf-8'}});
const policy = JSON.parse(py(`import json
from claude_discord.console.html_comments import VIEW_HEADERS
from claude_discord.console.server import _SECURITY_HEADERS
print(json.dumps([VIEW_HEADERS, _SECURITY_HEADERS["Content-Security-Policy"]]))`));
const frameHeaders = {...policy[0], 'Content-Type': 'text/html; charset=utf-8'};
const consolePolicy = policy[1];
// The shipped injection (html-comments/view), not a copy of it.
const overlayFile = path.join(root, 'claude_discord/console/static/html_overlay.js');
const inject = html => execFileSync(existsSync(python) ? python : 'python3', ['-c', `import sys
from claude_discord.console.html_comments import insert_overlay
overlay = open(sys.argv[1], encoding="utf-8").read()
sys.stdout.write(insert_overlay(sys.stdin.read(), overlay))`, overlayFile],
{cwd: root, input: html, encoding: 'utf8', env: {...process.env, PYTHONIOENCODING: 'utf-8'}});
const VIEW = '/console/api/html-comments/view';

async function openDocument(browser, html, {fallback = false} = {}) {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  if (fallback) await page.addInitScript(() => Object.defineProperty(CSS, 'highlights', {value:undefined}));
  const hits = [], cookies = {};
  const origin = 'http://console.test';
  const body = inject(html);
  await page.context().route('**/*', async route => {
    const url = route.request().url();
    cookies[url] = (await route.request().allHeaders()).cookie;
    // The Console's own policy: its frame-src governs where the document frame may navigate.
    if (url === origin + '/') return route.fulfill({
      contentType: 'text/html',
      headers: {'Set-Cookie': 'session=secret; SameSite=Strict', 'Content-Security-Policy': consolePolicy},
      body: `<!doctype html><iframe sandbox="allow-scripts" style="width:640px;height:380px"
        src="${VIEW}?path=x&rev=1"></iframe><script src="/parent.js"></script>`,
    });
    if (url === origin + '/parent.js') return route.fulfill({contentType: 'text/javascript',
      body: 'window.events = []; onmessage = e => events.push(e.data)'});
    if (url === origin + VIEW + '?path=x&rev=1') return route.fulfill({headers: frameHeaders, body});
    if (url.startsWith('https://cdn.jsdelivr.net/')) return route.continue();
    hits.push(url);
    return route.abort();
  });
  await page.goto(origin);
  async function receive(type) {
    await page.waitForFunction(type => events.some(e => e.type === type), type);
    return page.evaluate(type => events.splice(events.findIndex(e => e.type === type), 1)[0], type);
  }
  const send = data => page.evaluate(data => frames[0].postMessage(data, '*'), data);
  await receive('ready');
  const frame = page.mainFrame().childFrames()[0];
  assert.equal(page.frames().length, 2, 'one frame level: the document itself');
  return {frame, page, hits, cookies, send, receive};
}

for (const engine of engines) {
  test(engine + ' draws a Chart.js graph from an allowed CDN', async t => {
    const browser = await launchEngine(t, engine);
    const url = 'https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js';
    const {frame} = await openDocument(browser, '<!doctype html><canvas width="300" height="150"></canvas>');
    const loaded = await frame.evaluate(src => new Promise(resolve => {
      const script = document.createElement('script');
      script.onload = () => resolve(true);
      script.onerror = () => resolve(false);
      script.src = src;
      document.head.append(script);
      setTimeout(() => resolve(false), 8000);
    }), url);
    if (!loaded) {
      // Distinguish an unreachable CDN from a regression in the sandbox policy.
      const probe = await browser.newPage();
      const response = await probe.goto(url, {timeout:8000}).catch(() => null);
      if (!response?.ok()) return t.skip('Chart.js CDN unreachable');
      assert.fail('Chart.js did not load inside the live frame');
    }
    assert.ok(await frame.evaluate(() => {
      const canvas = document.querySelector('canvas');
      new Chart(canvas, {type:'bar', data:{labels:['a','b'], datasets:[{data:[1,2]}]},
        options:{animation:false, responsive:false}});
      return canvas.getContext('2d').getImageData(0, 0, 300, 150).data.some(value => value);
    }));
  });

  test(engine + ' live frame isolates scripted documents', async t => {
    const browser = await launchEngine(t, engine);
    const {frame, page, hits, cookies, receive} = await openDocument(browser, `<!doctype html>
      <form action="http://console.test/submit" method="post"></form><button>Try</button>
      <script>
      const blocked = fn => { try { return !fn() } catch { return true } };
      document.querySelector('button').onclick = async () => {
        const result = [blocked(() => parent.document), blocked(() => top.document),
          blocked(() => document.cookie), blocked(() => localStorage),
          blocked(() => open('https://example.com/popup')),
          blocked(() => top.location.href = 'http://console.test/exit')];
        document.forms[0].submit();
        const attempts = await Promise.allSettled([
          fetch('http://console.test/api', {credentials:'include'}),
          fetch('http://console.test/api', {method:'POST',headers:{'X-Console-Request':'1'}}),
          fetch('https://example.com/'),
          new Promise((ok, fail) => {
            const socket = new WebSocket('wss://example.com/');
            socket.onopen = ok; socket.onerror = fail;
          }),
          new Promise((ok, fail) => {
            const image = new Image();
            image.onload = ok; image.onerror = fail; image.src = 'https://example.com/beacon';
          }),
        ]);
        top.postMessage({type:'report', result, attempts:attempts.map(x => x.status)}, '*');
      };
      </script>`);
    await frame.click('button');
    const report = await receive('report');
    assert.deepEqual(report.result, Array(6).fill(true));
    assert.deepEqual(report.attempts, Array(5).fill('rejected'));
    // Navigating its own frame elsewhere could carry the document out in the URL.
    await frame.evaluate(() => { location.href = 'https://example.com/exit?text=secret'; }).catch(() => {});
    await page.waitForTimeout(500);
    assert.equal(page.context().pages().length, 1);
    assert.equal(page.url(), 'http://console.test/');
    assert.deepEqual(hits, []);
    // The Console loads the frame, so the request carries the Strict sign-in cookie. Playwright's
    // WebKit hides cookies from routes; a real server showed WebKit sending it too (2026-12-29).
    if (engine !== 'webkit') {
      assert.equal(cookies['http://console.test' + VIEW + '?path=x&rev=1'], 'session=secret');
    }
    // frame-src 'self' still lets the document navigate its frame to a Console URL. Chromium and
    // Firefox drop the cookie; WebKit sent it on a real server. API GETs must stay side-effect free.
    const api = 'http://console.test/console/api/board?text=secret';
    await page.frames()[1].evaluate(url => { location.href = url; }, api).catch(() => {});
    await page.waitForTimeout(500);
    assert.deepEqual(hits, [api]);
    if (engine !== 'webkit') assert.equal(cookies[api], undefined);
  });

  test(engine + ' cross-node quote survives page overrides and rewrites', async t => {
    const browser = await launchEngine(t, engine);
    const {frame, receive, send} = await openDocument(browser, `<!doctype html><html><head>
      <script>
        window.parent = null;
        window.postMessage = window.addEventListener = window.getSelection = () => null;
      </script></head><body><p>Same. A</p><p id="target">Sa<b>me.</b> B</p><p>Same. C</p>`);
    assert.equal(await frame.evaluate(() => document.compatMode), 'CSS1Compat');
    await frame.evaluate(() => {
      const p = document.querySelector('#target');
      document.getSelection().setBaseAndExtent(p.firstChild, 0, p.querySelector('b').firstChild, 3);
      document.dispatchEvent(new MouseEvent('mouseup', {bubbles: true}));
      document.getSelection().removeAllRanges();
      document.body.prepend('a completely new section');
    });
    const {anchor} = await receive('select');
    assert.deepEqual(anchor, {kind:'text', exact:'Same.', prefix:'Same. A', suffix:' BSame. C', start:7});
    await send({action:'anchors', comments:[
      {id:'a', status:'needs_agent', anchor},
      {id:'b', status:'resolved', anchor:{...anchor, exact:'removed'}},
    ]});
    assert.deepEqual(await receive('placed'), {type:'placed', found:['a'], missing:['b']});
    assert.ok(await frame.evaluate(() => {
      if (!CSS.highlights || !window.Highlight) return true;
      const [range] = CSS.highlights.get('console-needs_agent');
      return range.toString() === 'Same.' && range.commonAncestorContainer.id === 'target';
    }));
    await frame.click('#target b');
    assert.equal((await receive('focus')).id, 'a');
  });

  test(engine + ' renders fallback boxes without changing the body', async t => {
    const browser = await launchEngine(t, engine);
    const {frame, send, receive, page} = await openDocument(browser,
      '<!doctype html><p>Fallback</p>', {fallback:true});
    const before = await page.screenshot();
    await send({action:'anchors', comments:[{id:'f', status:'needs_person',
      anchor:{kind:'text', exact:'Fallback', start:0}}]});
    assert.deepEqual((await receive('placed')).found, ['f']);
    assert.equal(await frame.evaluate(() => document.body.innerHTML), '<p>Fallback</p>');
    assert.notDeepEqual(await page.screenshot(), before);
    await send({action:'anchors', comments:[]});
    await receive('placed');
    assert.deepEqual(await page.screenshot(), before);
  });

  test(engine + ' relocates a moved row only when its text is unique', async t => {
    const browser = await launchEngine(t, engine);
    const {frame, send, receive} = await openDocument(browser,
      '<!doctype html><ul><li>First</li><li>Target</li></ul>');
    await send({action:'mode', mode:'pick'});
    await frame.click('li:last-child');
    const {anchor} = await receive('pick');
    const anchors = {action:'anchors', comments:[{id:'row', status:'needs_agent', anchor}]};
    await frame.evaluate(() => document.querySelector('ul').insertAdjacentHTML('afterbegin', '<li>Inserted</li>'));
    await send(anchors);
    assert.deepEqual((await receive('placed')).found, ['row']);
    await frame.click('li:last-child');
    assert.equal((await receive('focus')).id, 'row');
    await frame.evaluate(() => document.querySelector('ul').insertAdjacentHTML('beforeend', '<li>Target</li>'));
    await send(anchors);
    assert.deepEqual((await receive('placed')).missing, ['row']);
  });

  test(engine + ' pick, cancel, place and scroll to an element', async t => {
    const browser = await launchEngine(t, engine);
    const {frame, send, receive} = await openDocument(browser,
      '<!doctype html><div style="height:1200px"></div><button id="a:b"><script>void 0</script>Chart<style>.never{color:red}</style></button>');
    await send({action:'mode', mode:'pick'});
    await frame.press('button', 'Escape');
    await receive('cancel');
    await send({action:'mode', mode:'pick'});
    await frame.hover('button');
    await frame.click('button');
    const {anchor} = await receive('pick');
    assert.equal(anchor.kind, 'element');
    assert.equal(anchor.text, 'Chart');
    assert.equal(anchor.box.length, 4);
    assert.ok(anchor.box.every(n => n >= 0 && n <= 1));
    await frame.evaluate(() => { document.body.prepend(document.createElement('button')); scrollTo(0, 0); });
    await send({action:'anchors', comments:[{id:'e', status:'resolved', anchor}]});
    assert.deepEqual((await receive('placed')).found, ['e']);
    await send({action:'scroll', id:'e'});
    await frame.waitForFunction(() => scrollY > 700);
    await send({action:'getScroll'});
    assert.ok((await receive('scroll')).ratio > 0.95);
    await send({action:'scroll', ratio:0.4});
    await frame.waitForFunction(() => Math.abs(scrollY / (document.documentElement.scrollHeight - innerHeight) - 0.4) < 0.01);
  });
}

const file = '/console/api/files/42/' + 'a'.repeat(32) + '/report.HTML';
const quote = {kind:'text', exact:'Original', prefix:'', suffix:'', start:0};
async function viewer(t, engine, width, failures = 0, touch = false) {
  const browser = await launchEngine(t, engine);
  const page = await browser.newPage({viewport:{width, height:800},hasTouch:touch});
  page.setDefaultTimeout(7000);
  const posts = [];
  const doc = {revision:'1', thread:'t42', comments:[{id:'a', anchor:quote, status:'needs_person',
    replies:[{role:'agent', body:'Private reply'}]}]};
  await routeConsole(page, (route, {pathname, request, url}) => {
    const json = value => route.fulfill({json:value});
    if (pathname.endsWith('/preview/html-comments')) return json({enabled:true, store:true});
    if (pathname.endsWith('/board')) return json({items:[], slots:{}, places:[], pages:[]});
    if (!pathname.includes('/html-comments')) return json({});
    if (request.method() === 'GET') {
      assert.equal(url.searchParams.get('path'), file);
      const title = doc.revision === '1' ? 'Original' : 'Changed';
      const html = '<!doctype html><p>' + title + '</p><div style="height:4000px"></div>' +
        '<script>window.log=[];onmessage=e=>log.push(e.data)</script>';
      return json(url.searchParams.get('since') === doc.revision ? doc : {...doc, html});
    }
    const data = request.postDataJSON();
    posts.push({pathname, data});
    const comment = data.anchor ? {id:'b', anchor:data.anchor, replies:[]} : doc.comments[0];
    if (data.anchor) doc.comments.push(comment);
    if (data.body) comment.replies.push({role:'person', body:data.body});
    comment.status = data.body ? 'needs_agent' : 'resolved';
    return json({comment, delivery:data.anchor ? 'failed' : undefined});
  });
  let loads = 0;
  const views = [];
  await page.route('**/html-comments/view?*', route => {
    const url = new URL(route.request().url());
    views.push({path:url.searchParams.get('path'), rev:url.searchParams.get('rev')});
    if (++loads <= failures) return route.fulfill({status:502, contentType:'text/html', body:'Bad gateway'});
    const title = doc.revision === '1' ? 'Original' : 'Changed';
    return route.fulfill({headers:frameHeaders, body:inject('<!doctype html><p>' + title +
      '</p><div style="height:4000px"></div><script>window.log=[];onmessage=e=>log.push(e.data)</script>')});
  });
  await page.goto('http://console.test/', {timeout:30000});
  assert.ok(await page.evaluate(() => !!window.ConsoleHtmlComments));
  await page.waitForFunction(() => ConsoleHtmlComments.enabled(), null, {timeout:30000});
  await page.evaluate(({path,touch}) => {
    document.documentElement.lang = touch ? 'ja' : 'en';
    const register = ConsoleNet.busy;
    window.checks = new Set();
    ConsoleNet.busy = check => {
      checks.add(check);
      const remove = register(check);
      return () => { checks.delete(check); remove(); };
    };
    ConsoleHtmlComments.button(path, 'report.HTML').click();
  }, {path:file,touch});
  const dialog = page.locator('.hc-dialog');
  const inner = dialog.frameLocator('iframe');
  if (failures < 2) {
    await inner.getByText('Original').waitFor();
    await oneFrame(page);
  }
  return {page, dialog, inner, posts, doc, views, loads:() => loads};
}

// iOS Safari left a srcdoc frame nested in a sandboxed frame blank: keep one level, by URL.
async function oneFrame(page) {
  assert.equal(page.frames().length, 2);
  assert.equal(await page.locator('.hc-dialog iframe').count(), 1);
  assert.equal(await page.locator('[srcdoc]').count(), 0);
  assert.equal(await page.locator('.hc-dialog iframe').getAttribute('sandbox'), 'allow-scripts');
  assert.equal(await page.frames()[1].evaluate(() => document.querySelectorAll('iframe,[srcdoc]').length), 0);
}

for (const engine of engines) {
  test(engine + ' retries a transient loader error and bounds persistent failures', async t => {
    const first = await viewer(t, engine, 1280, 1);
    assert.equal(first.loads(), 2);
    await first.page.close();
    const {dialog, inner, loads} = await viewer(t, engine, 1280, 2);
    await dialog.getByText('Could not load HTML').waitFor();
    assert.equal(loads(), 2);
    await dialog.getByText('Retry', {exact:true}).click();
    await inner.getByText('Original').waitFor();
    assert.equal(loads(), 3);
  });

  for (const width of [390,1280]) test(engine + ' per-comment activity and speakers at '+width, async t => {
    const {dialog, doc, page, inner} = await viewer(t, engine, width);
    if (width===390) await dialog.getByRole('button',{name:'Comments',exact:true}).click();
    doc.working=true;
    const element={kind:'element',tag:'html',selector:'html:nth-of-type(1)',text:'(() => { hidden script',box:[0,0,1,1]};
    doc.comments[0].replies.unshift({role:'person',body:'Change color'});
    for (const activity of ['thinking','next','queued',null]) doc.comments.push({
      id:'id-'+activity,anchor:element,status:'needs_agent',activity,replies:[{role:'person',body:'Request '+activity}]
    });
    const cards=dialog.locator('.hc-list article');
    await cards.nth(4).waitFor();
    const active=dialog.locator('article[data-activity=thinking]');
    assert.equal(await active.count(),1);
    assert.equal(await dialog.locator('.hc-working').count(),1);
    assert.match(await active.innerText(),/AI is thinking/);
    assert.match(await cards.nth(2).innerText(),/Next/);
    assert.match(await cards.nth(3).innerText(),/Queued/);
    assert.doesNotMatch(await dialog.innerText(),/hidden script|<html>/);
    const person=cards.first().locator('.hc-person'), ai=cards.first().locator('.hc-agent');
    assert.ok((await person.boundingBox()).x>(await ai.boundingBox()).x);
    assert.notEqual(await person.evaluate(e=>getComputedStyle(e).backgroundColor),
      await ai.evaluate(e=>getComputedStyle(e).backgroundColor));
    assert.ok(await active.evaluate(e=>e.getAnimations({subtree:true}).length>0));
    await page.emulateMedia({reducedMotion:'reduce'});
    assert.equal(await active.evaluate(e=>e.getAnimations({subtree:true}).length),0);
    const draft=cards.nth(2).getByPlaceholder('Reply');
    await draft.fill('Still typing');
    doc.comments[1].status='needs_person';
    doc.comments[1].activity=null;
    doc.comments[2].activity='thinking';
    await cards.nth(2).locator('.hc-working').waitFor();
    assert.equal(await draft.inputValue(),'Still typing');
    assert.equal(await active.count(),1);
    assert.ok(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth));
    if (width===390) await dialog.getByRole('button',{name:'Comments',exact:true}).click();
    await dialog.getByText('Pick element').click();
    await inner.locator('p').click();
    await dialog.locator('.hc-compose blockquote').waitFor();
    assert.equal(await dialog.locator('.hc-compose blockquote').innerText(),'Original');
  });

  test(engine + ' draft replies block automatic sign-in reload until cleared or closed', async t => {
    const {page, dialog} = await viewer(t, engine, 1280);
    const busy = () => page.evaluate(() => [...checks].some(check => check()));
    const reply = dialog.getByPlaceholder('Reply');
    assert.equal(await busy(), false);
    assert.equal(await reply.getAttribute('data-ephemeral'), '');
    await reply.fill('Unsent');
    assert.equal(await busy(), true);
    await reply.fill('');
    assert.equal(await busy(), false);
    await reply.fill('Another draft');
    await dialog.getByText('Close', {exact:true}).click();
    await dialog.waitFor({state:'detached'});
    assert.equal(await page.evaluate(() => checks.size), 0);
  });

  test(engine + ' comment viewer preserves a selection and drafts across rewrites', async t => {
    const {page, dialog, inner, posts, doc, views} = await viewer(t, engine, 1280);
    await dialog.getByText('Private reply').waitFor();
    const card = dialog.getByRole('article').filter({hasText:'Private reply'});
    const reply = card.getByPlaceholder('Reply');
    await reply.fill('My reply');
    await inner.locator('p').click();
    await inner.locator('p').evaluate(p => {
      getSelection().removeAllRanges();
      getSelection().selectAllChildren(p);
      p.dispatchEvent(new MouseEvent('mouseup', {bubbles:true}));
      scrollTo(0, (document.documentElement.scrollHeight - innerHeight) * 0.6);
    });
    const box = dialog.getByPlaceholder('Comment');
    await box.fill('My draft');
    doc.revision = '2';
    await inner.getByText('Changed').waitFor();
    await oneFrame(page);
    assert.deepEqual(views, [{path:file, rev:'1'}, {path:file, rev:'2'}]);
    await dialog.getByText('Lost their place').waitFor();
    assert.ok(await inner.locator('p').evaluate(() =>
      Math.abs(scrollY / (document.documentElement.scrollHeight - innerHeight) - 0.6) < 0.05));
    assert.equal(await reply.inputValue(), 'My reply');
    assert.equal(await box.inputValue(), 'My draft');
    assert.deepEqual(posts, []);
    await box.press('Control+Enter');
    await dialog.getByText(/not delivered/i).waitFor();
    assert.deepEqual(posts[0].data, {path:file, anchor:quote, body:'My draft'});
    await reply.press('Meta+Enter');
    await card.locator('p').filter({hasText:'My reply'}).waitFor();
    assert.ok(posts[1].pathname.endsWith('/a/replies'));
    await card.getByText('Resolve').click();
    await dialog.getByText('Resolved', {exact:true}).waitFor();
    assert.ok(posts[2].pathname.endsWith('/a/resolve'));
    assert.doesNotMatch(await inner.locator('p').evaluate(() => JSON.stringify(window.log)), /Private reply|My draft|My reply/);
  });

  test(engine + ' comment viewer requires explicit send and isolates mobile drafts', async t => {
    const {page, dialog, inner, posts} = await viewer(t, engine, 800);
    const toggle = dialog.getByRole('button', {name:'Comments'});
    const reply = dialog.getByText('Private reply');
    assert.equal(await reply.isVisible(), false);
    await toggle.click();
    await reply.waitFor();
    await toggle.click();
    await reply.waitFor({state:'hidden'});
    const box = dialog.getByPlaceholder('Comment');
    await page.evaluate(anchor => window.postMessage({type:'select', anchor}, '*'), quote);
    const forge = anchor => inner.locator('p').evaluate((_, anchor) =>
      top.postMessage({type:'select', anchor}, '*'), anchor);
    await forge({...quote, exact:'x'.repeat(1001)});
    await forge({...quote, exact:'<img>', body:'Injected'});
    await dialog.getByText('<img>', {exact:true}).waitFor();
    assert.equal(await box.inputValue(), '');
    await box.fill('Typed');
    await forge(quote);
    assert.deepEqual(posts, []);
    await dialog.locator('.hc-compose').getByText('Send').click();
    await dialog.getByText('Typed').waitFor();
    assert.deepEqual(posts.map(p => p.data), [{path:file, body:'Typed', anchor:{...quote, exact:'<img>'}}]);
    await inner.locator('p').evaluate(() => {
      for (const missing of [['a', 'unknown'], ['a', 2], ['a', ,], ['a', 'b', 'a']]) {
        top.postMessage({type:'placed', missing}, '*');
      }
      top.postMessage({type:'focus', id:'a'}, '*');
    });
    await dialog.locator('article.selected').waitFor();
    assert.equal(await dialog.locator('.hc-list > article:first-child.selected').count(), 1);
    await toggle.click();
    await dialog.getByText('Pick element').click();
    await inner.locator('p').click();
    await box.waitFor();
    await box.press('Escape');
    await box.waitFor({state:'hidden'});
    assert.equal(posts.length, 1);
    await dialog.getByText('Close', {exact:true}).click();
    await dialog.waitFor({state:'detached'});
  });
}

async function editViewer(t, engine, width, raw) {
  const {page, dialog, inner, doc} = await viewer(t, engine, width);
  const source = (op, patches = []) => execFileSync(existsSync(python) ? python : 'python3', ['-c', `
import sys,json
from pathlib import Path
from claude_discord.console.html_edit import Source
from claude_discord.console.html_comments import insert_overlay
html,op,patches=json.load(sys.stdin)
src=Source(html)
if op=="view": print(insert_overlay(src.marked(),Path("claude_discord/console/static/html_editor.js").read_text()))
if op=="tree": print(json.dumps(dict(tree=src.tree(),styles=src.css())))
if op=="opening": print(json.dumps(dict(opening=src.opening(*patches))))
if op=="patch":
    data=src.patch(patches["patches"]) if "patches" in patches else html.encode()
    if "styles" in patches: data=Source(data.decode()).patch_styles(patches["styles"])
    sys.stdout.buffer.write(data)
`],{cwd:root,encoding:'utf8',input:JSON.stringify([raw,op,patches])});
  const history=[];
  await page.route('**/html-comments/edit*', route => {
    if (route.request().method()==='GET') return route.fulfill({json:{revision:doc.revision,...JSON.parse(source('tree')),canUndo:history.length>0,history:history.map((v,i)=>({id:String(i),size:v.length,time:Date.now()-i}))}});
    const body=route.request().postDataJSON();
    assert.equal(body.revision,doc.revision);
    if (body.opening) return route.fulfill({json:JSON.parse(source('opening',body.opening))});
    const next=body.undo ? history[0] : body.version ? history[Number(body.version)] : source('patch',body);
    if (body.preview) return route.fulfill({json:{diff:'-'+raw+'\n+'+next}});
    history.unshift(raw);
    raw=next;
    doc.revision=String(Number(doc.revision)+1);
    return route.fulfill({json:{revision:doc.revision}});
  });
  await page.route('**/html-comments/view?*',route => route.fulfill({headers:frameHeaders,
    body:route.request().url().includes('edit=1') ? source('view') : inject(raw)}));
  return {page,dialog, inner, saved:()=>raw};
}

function studioClick(dialog, width) {
  const button=name=>dialog.getByRole("button",{name,exact:true});
  return async name=>{
    if (width===390 && ["History","Undo","Find"].includes(name)) await button("More").click();
    const modal=dialog.locator(".hc-pop[open]");
    if (await modal.count() && ["Paragraph","Table"].includes(name)) {
      return modal.getByRole("button",{name,exact:true}).click();
    }
    return button(name).click();
  };
}

for (const engine of engines) for (const width of [1280, 390]) test(engine + ' shows original tags around editable content at ' + width, async t => {
  const opening = '<p class="lead" data-note="&lt;notice&gt;">';
  const {dialog, inner} = await editViewer(t, engine, width, '<section>'+opening+'Text only</p></section>');
  const click = studioClick(dialog,width);
  await click('Edit');
  await inner.getByText('Text only').click();
  await click('HTML');
  const panel = dialog.locator('.hc-source');
  assert.deepEqual(await panel.locator('code').allTextContents(), [opening, '</p>']);
  assert.equal(await panel.locator('textarea').inputValue(), 'Text only');
  assert.ok(await panel.locator('code').evaluateAll(tags => tags.every(tag => !tag.isContentEditable)));
  assert.ok(await panel.evaluate(el => {
    const [start,end] = el.querySelectorAll('code');
    const box = el.querySelector('textarea').getBoundingClientRect();
    return start.getBoundingClientRect().bottom <= box.top &&
      end.getBoundingClientRect().top >= box.bottom && el.scrollWidth <= el.clientWidth;
  }));
});

for (const engine of engines) for (const width of [1280, 390]) test(engine + ' source edit, structural tools and undo at ' + width, async t => {
  const original = '<section><p>Original</p>\r\n<p>Second</p></section><script>document.body.insertAdjacentHTML("beforeend","<i>dynamic</i>")</script>';
  const {dialog, inner, saved} = await editViewer(t, engine, width, original);
  const click = studioClick(dialog,width);
  await click('Edit');
  await inner.locator('i').click();
  await dialog.getByText(/cannot be edited/).waitFor();
  await inner.locator('p').first().click();
  await inner.locator('[contenteditable]').fill('New & fresh');
  await click('↓');
  await inner.locator('p').nth(1).filter({hasText:'New'}).waitFor();
  await click('↑');
  await click('Duplicate');
  await inner.locator('p').nth(2).waitFor();
  await click('Delete');
  await inner.locator('p').nth(2).waitFor({state:'detached'});
  await inner.getByText('Second').click();
  await click('HTML');
  await dialog.locator('.hc-source textarea').fill('<b>Bold</b>');
  await click('Apply');
  await inner.locator('b').waitFor();
  assert.ok(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth));
  await click('Save');
  await dialog.locator('.hc-diff').waitFor();
  assert.equal(saved(),original);
  await click('Confirm save');
  await dialog.getByRole('button',{name:'Edit',exact:true}).waitFor();
  assert.equal(saved(),original.replace('Original','New &amp; fresh').replace('Second','<b>Bold</b>'));
  await inner.getByText('New & fresh').waitFor();
  await click('Edit');
  await click('Undo');
  await click('Restore');
  await inner.getByText('Original').waitFor();
  assert.equal(saved(),original);
  await click('Edit');
  await inner.locator('i').waitFor();
  const select = async locator => {
    await locator.click();
    await locator.evaluate(el => {
      const range=document.createRange();
      range.setStart(el.firstChild,0);
      range.setEnd(el.firstChild,3);
      const selection=getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
  };
  await select(inner.locator('p').first());
  await click('Bold');
  await inner.getByText('Ori',{exact:true}).waitFor();
  await select(inner.locator('p').nth(1));
  await click('Emphasis');
  await inner.locator('em').waitFor();
  await inner.locator('p').nth(1).click();
  await click('Insert');
  await click('Paragraph');
  await inner.locator('p').nth(2).waitFor();
  await select(inner.locator('p').nth(2));
  await click('Link');
  await dialog.getByLabel('URL',{exact:true}).fill('javascript:bad');
  await click('Add link');
  await dialog.getByText(/Invalid URL/).waitFor();
  await dialog.getByLabel('URL',{exact:true}).fill('https://example.org/');
  await click('Add link');
  await inner.locator('a').waitFor();
  for (const label of ['Bulleted list','Numbered list','Table']) {
    await inner.locator('p').first().click();
    await click('Insert');
    if (label==='Table') {
      await dialog.getByLabel('Rows').fill('2');
      await dialog.getByLabel('Columns').fill('3');
    }
    await click(label);
  }
  await inner.locator('td').nth(5).waitFor();
  assert.equal(await inner.locator('td').count(),6);
  assert.ok(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth));
  await click('Save');
  await dialog.locator('.hc-diff').waitFor();
  assert.equal(saved(),original);
  await click('Confirm save');
  await inner.locator('td').nth(5).waitFor();
  await click('Edit');
  for (const tag of ['<strong>Ori</strong>','<em>Sec</em>','<a href="https://example.org/">','<ul>','<ol>','<table>']) assert.ok(saved().includes(tag),tag);
  await click('History');
  await dialog.locator('.hc-versions button').nth(1).click();
  await dialog.locator('.hc-diff').waitFor();
  await click('Restore');
  await inner.getByText('New & fresh').waitFor();
  assert.equal(saved(),original.replace('Original','New &amp; fresh').replace('Second','<b>Bold</b>'));
});

for (const engine of engines) test(engine + ' centers every Japanese toolbar label on a touch screen', async t => {
  const {dialog, page} = await viewer(t, engine, 390, 0, true);
  await page.evaluate(async () => {
    document.documentElement.classList.add('preview-fluent');
    await document.fonts.ready;
  });
  const offsets = await dialog.locator('.hc-bar:visible .btn:visible').evaluateAll(buttons =>
    buttons.map(button => {
      const range = document.createRange();
      range.selectNodeContents(button);
      const text = range.getBoundingClientRect();
      const box = button.getBoundingClientRect();
      return [button.textContent, (text.top + text.bottom - box.top - box.bottom) / 2];
    }));
  assert.equal(offsets.length, 6);
  const shifts = offsets.map(([,dy]) => dy);
  assert.ok(shifts.every(dy => Math.abs(dy) <= 1), JSON.stringify(offsets));
  assert.ok(Math.max(...shifts) - Math.min(...shifts) <= 1, JSON.stringify(offsets));
  await page.setViewportSize({width:1280,height:800});
  assert.equal(await dialog.locator('.hc-toggle').isVisible(), false);
});

for (const engine of engines) for (const width of [1280,390]) test(engine+' source tools at '+width, async t => {
  const raw = '<style>.lead{color:blue}</style><style>article{padding:2px}</style>'+
    '<section id="taken"><article class="card"><p data-note="sample"><span class="lead">Apple &amp; tea</span></p>'+
    '<p>Apple Apple</p></article></section><p id="runtime">Apple</p><script>document.getElementById("runtime").textContent="Live";document.body.insertAdjacentHTML("beforeend","<b>Apple</b>")</script>';
  const {dialog,inner,saved}=await editViewer(t,engine,width,raw);
  const click=studioClick(dialog,width);
  await click('Edit');
  await inner.locator('span.lead').click();
  if (width===390) await click('Attributes');
  const crumbs=dialog.locator('.hc-path button');
  await crumbs.nth(3).waitFor({timeout:4000});
  assert.deepEqual(await crumbs.allTextContents(),['section','article','p','span']);
  await crumbs.nth(2).click();
  await dialog.locator('.hc-path [aria-current]').filter({hasText:/^p$/}).waitFor();
  await dialog.getByLabel('id',{exact:true}).fill('taken');
  await dialog.getByText(/already used/).waitFor();
  await dialog.getByLabel('id',{exact:true}).fill('intro');
  await click('lead');
  await click('Apply attributes');
  await inner.locator('p#intro.lead').waitFor();
  await click('CSS');
  await dialog.getByLabel('Style block').selectOption('1');
  const css=dialog.getByLabel('CSS source');
  await css.fill('x</STYLE>');
  await dialog.getByText(/Invalid CSS/).waitFor();
  await css.fill('article{padding:9px}');
  await inner.locator('article').evaluate(el=>new Promise(resolve=>{
    const check=()=>getComputedStyle(el).paddingTop==='9px'?resolve():requestAnimationFrame(check);check();
  }));
  await click('Find');
  await dialog.getByLabel('Find text').fill('Apple');
  await dialog.getByText('1 / 3',{exact:true}).waitFor();
  await click('Next');
  await dialog.getByText('2 / 3',{exact:true}).waitFor();
  await click('Previous');
  await dialog.getByLabel('Replace with').fill('Tea');
  await click('Replace');
  await inner.getByText('Tea & tea').waitFor();
  await dialog.getByLabel('Replace with').fill('Pear');
  await click('Replace all');
  await inner.getByText('Pear Pear').waitFor();
  assert.equal(await inner.locator('b').textContent(),'Apple');
  assert.equal(await inner.locator('#runtime').textContent(),'Live');
  assert.ok(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth));
  await click('Save');
  await dialog.locator('.hc-diff').waitFor();
  assert.equal(saved(),raw);
  await click('Confirm save');
  await dialog.getByRole('button',{name:'Edit',exact:true}).waitFor();
  assert.equal(saved(),raw.replace('padding:2px','padding:9px').replace('data-note="sample"','data-note="sample" id="intro" class="lead"')
    .replace('Apple &amp;', 'Tea &amp;').replace('Apple Apple','Pear Pear'));
});

for (const engine of engines) for (const width of [1440,390]) for (const theme of ['light','dark']) {
  test(engine+' studio '+width+' '+theme,async t=>{
    const {dialog,inner,page,saved}=await editViewer(t,engine,width,
      '<style>body{padding:26px}h1{margin:50px 0}section{padding:14px}</style><h1>First</h1><section><h2>Another</h2><p class="lead">Alpha</p></section>');
    await page.emulateMedia({colorScheme:theme});
    if(theme==='dark') await page.evaluate(()=>document.documentElement.classList.add('preview-fluent'));
    const click=name=>dialog.getByRole('button',{name,exact:true}).click();
    await click('Edit');
    const nav=dialog.locator('.hc-nav'), top=dialog.locator('.hc-top');
    await top.waitFor({timeout:2500});
    assert.ok(await top.evaluate(e=>e.scrollWidth<=e.clientWidth && e.offsetHeight<=64));
    if(width===390) await click('Headings');
    await nav.getByRole('searchbox').fill('Anoth');
    assert.equal(await nav.locator('button[data-level]:visible').count(),1);
    await nav.locator('button[data-level]').click();
    await inner.locator('h2[contenteditable]').waitFor();
    await inner.locator('p').click();
    await inner.locator('p').fill('Beta');
    const tools=dialog.locator('.hc-float');
    await tools.waitFor();
    const r=await tools.boundingBox();
    assert.ok(r.x>=0 && r.x+r.width<=width);
    if(width===390) assert.ok(await tools.locator('button').evaluateAll(bs=>bs.every(b=>b.offsetHeight>=44 && b.offsetWidth>=44)));
    await click('Undo edit');
    await inner.getByText('Alpha').waitFor();
    await click('Redo edit');
    await inner.getByText('Beta').waitFor();
    await click('Preview');
    assert.equal(await tools.isVisible(),false);
    await inner.locator('[contenteditable]').waitFor({state:'detached'});
    await click('Edit');
    if(width===390) await click('More');
    await click('Zoom in');
    await dialog.getByText('110%',{exact:true}).waitFor();
    if(width===390) await click('More');
    await inner.getByText('Beta').click();
    await click('HTML');
    await dialog.locator('.hc-source textarea').waitFor();
    assert.ok(await dialog.evaluate(e=>e.scrollWidth<=e.clientWidth));
    await click('Save');
    await click('Confirm save');
    await dialog.getByRole('button',{name:'Edit',exact:true}).waitFor();
    assert.match(saved(),/>Beta</);
  });
}

for (const engine of engines) test(engine+' studio code, clear, format and diff',async t=>{
  const {dialog,inner,saved}=await editViewer(t,engine,1440,'<section><p>Alpha</p><p>Beta</p></section>');
  const click=studioClick(dialog,1440);
  await click('Edit');
  const first=inner.locator('p').first();
  await first.click();
  await first.evaluate(el=>{
    const r=document.createRange();
    r.selectNodeContents(el.firstChild);
    const s=getSelection();
    s.removeAllRanges();
    s.addRange(r);
  });
  await click('Code');
  await inner.locator('code').click();
  await click('Clear formatting');
  await inner.locator('code').waitFor({state:'detached'});
  await first.click();
  await dialog.locator('.hc-path button').first().click();
  await dialog.locator('.hc-source code').first().filter({hasText:'<section>'}).waitFor();
  await click('Format HTML');
  assert.match(await dialog.locator('.hc-source textarea').inputValue(),/<\/p>\n<p>/);
  await click('Apply');
  await click('Diff');
  await dialog.locator('.hc-diff').waitFor();
  assert.equal(saved(),'<section><p>Alpha</p><p>Beta</p></section>');
});

for (const engine of engines) test(engine + ' streams the AI draft into the comment until the reply replaces it', async t => {
  const {dialog, doc, page} = await viewer(t, engine, 1280);
  doc.working = true;
  for (let i = 1; i <= 4; i++) doc.comments[0].replies.push({role:'person', body:'Earlier request ' + i},
    {role:'agent', body:'Earlier reply ' + i});
  Object.assign(doc.comments[0], {status:'needs_agent', activity:'thinking', draft:'Reading the file'});
  const live = dialog.locator('.hc-list article .hc-live');
  await live.getByText('Reading the file').waitFor();
  assert.match(await live.innerText(), /AI \(writing\)/);
  doc.comments[0].draft = 'Reading the file.\n\nChanging the heading';
  await live.getByText('Changing the heading').waitFor();
  const card = dialog.locator('.hc-list article').first();
  const top = async sel => (await card.locator(sel).first().boundingBox()).y;
  // The state and the draft sit under the discussion, right above the reply box.
  assert.ok(await top('.hc-messages:not(.hc-live)') < await top('.hc-live'));
  assert.ok(await top('.hc-live') < await top('.hc-chip'));
  assert.ok(await top('.hc-chip') < await top('textarea'));
  await card.locator('textarea').scrollIntoViewIfNeeded();
  assert.ok(await card.locator('.hc-chip').evaluate(e => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }));
  if (process.env.MD_SHOTS) await page.screenshot({path:path.join(process.env.MD_SHOTS, 'html-comment-draft.png')});
  doc.comments[0].replies.push({role:'agent', body:'Changed the heading'});
  Object.assign(doc.comments[0], {status:'needs_person', activity:undefined, draft:undefined});
  await dialog.locator('.hc-messages:not(.hc-live) .hc-agent').getByText('Changed the heading').waitFor();
  assert.equal(await live.isHidden(), true);
  if (process.env.MD_SHOTS) await page.screenshot({path:path.join(process.env.MD_SHOTS, 'html-comment-reply.png')});
});
