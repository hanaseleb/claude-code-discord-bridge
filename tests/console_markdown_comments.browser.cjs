const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {routeConsole} = require('./console_static.cjs');
const {launchBrowser} = require('./console_browser.cjs');
const file = '/console/api/files/42/' + 'a'.repeat(32) + '/report.markdown';
const sample = [
  '# 週次レポート', '', '## 今週の進捗', '', '申込件数は **120件** でした。', '',
  '- 新規のお申し込みは80件', '- 継続のお申し込みは40件', '',
  '## 地域別の集計', '', '| 地域 | 件数 | 前週比 |', '| --- | ---: | ---: |',
  '| 東京 | 72 | +8 |', '| 大阪 | 48 | +4 |', '', '## 次の予定', '',
  '金曜日に最新の集計を共有します。', '', '## 集計方法', '',
  '申込日を基準に、月曜日から日曜日までの件数を集計しています。', '',
  '> 受付後にキャンセルされた分は、翌週の集計で調整します。', '', '```js', 'const count = 120;', '```', '',
  '<script>top.bad=true</script>', ''
].join('\r\n');
const engines = process.env.CONSOLE_TEST_ALL_ENGINES === '1' ? ['chromium','webkit'] : ['chromium'];

async function viewer(t, engine, width, colorScheme) {
  const browser = engine === 'chromium' ? await launchBrowser(t) : await require('playwright').webkit.launch();
  if (engine !== 'chromium') t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width,height:844},colorScheme,hasTouch:width===390});
  page.setDefaultTimeout(5500);
  // Headless WebKit has no audio device for the unrelated notification chime.
  await page.addInitScript(()=>{ window.AudioContext=window.webkitAudioContext=undefined; });
  const errors = [], comments = [], saves = [];
  page.on('pageerror', err => errors.push(err.message));
  const doc = {markdown:sample, revision:'1'};
  await routeConsole(page, (route, {pathname,request,url}) => {
    const json = value => route.fulfill({json:value});
    if (pathname.endsWith('/preview/html-comments')) return json({enabled:true,store:true});
    if (pathname.endsWith('/board')) return json({items:[], slots:{}, places:[], pages:[]});
    if (!pathname.includes('/html-comments')) return json({});
    assert.ok(!pathname.endsWith('/view'));
    if (request.method()==='GET') {
      assert.equal(url.searchParams.get('path'),file);
      if (pathname.endsWith('/edit')) return json({...doc,history:[]});
      return json({comments,...(url.searchParams.get('since')===doc.revision ? {} : doc)});
    }
    const body=request.postDataJSON();
    if (pathname.endsWith('/edit')) {
      if (body.preview) return json({diff:'-'+doc.markdown+'\n+'+body.markdown});
      saves.push(body);
      doc.markdown=body.markdown;
      doc.revision+='1';
      return json({revision:doc.revision});
    }
    const comment={id:'one',anchor:body.anchor,status:'needs_agent',replies:[{role:'person',body:body.body}]};
    comments.push(comment);
    return json({comment});
  });
  await page.goto('http://console.test/',{timeout:30000});
  await page.waitForFunction(()=>ConsoleHtmlComments.enabled());
  await page.evaluate(path=>{
    document.documentElement.lang='ja';
    document.documentElement.classList.toggle('preview-fluent',matchMedia('(prefers-color-scheme:dark)').matches);
    ConsoleHtmlComments.attachment(path,'週次レポート.markdown').click();
  },file);
  const dialog=page.locator('.hc-dialog'), inner=dialog.locator('.hc-markdown');
  await inner.locator('h1').waitFor();
  assert.equal(await dialog.locator('iframe').count(),0);
  assert.equal(await inner.locator('script').count(),0);
  assert.equal(await page.evaluate(()=>window.bad),undefined);
  const click=name=>dialog.getByRole('button',{name,exact:true}).click();
  const shot=async name=>{
    if(process.env.MD_SHOTS && engine==='chromium' && colorScheme==='light')
      await page.screenshot({path:path.join(process.env.MD_SHOTS,name+'.png')});
  };
  return {page,dialog,inner,errors,comments,doc,saves,click,shot};
}

for (const engine of engines) for (const width of [1440,390]) for (const theme of ['light','dark']) {
  test(engine+' Markdown '+width+' '+theme, async t=>{
    const {page,dialog,inner,errors,comments,doc,saves,click,shot}=await viewer(t,engine,width,theme);
    await inner.locator('strong').evaluate(el=>{
      const sel=el.ownerDocument.getSelection();
      sel.selectAllChildren(el);
      el.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));
    });
    await dialog.locator('.hc-compose textarea').fill('前週比も記載してください。');
    await click('送信');
    await dialog.locator('.hc-list article').waitFor();
    assert.equal(comments[0].anchor.exact,'120件');
    assert.deepEqual(errors,[]);
    if (process.env.MD_SHOTS) await page.locator('.toast').first().waitFor({state:'hidden',timeout:10000});
    if(width===390) await click('コメント');
    await shot(width===390?'phone-comments':'pc-comments');
    await click('編集');
    const paper=inner.locator('.hc-paper'), box=dialog.locator('.hc-source textarea');
    await paper.locator('h1[data-block]').waitFor();
    const top=dialog.locator('.hc-top');
    assert.ok(await top.evaluate(e=>e.scrollWidth<=e.clientWidth && e.offsetHeight<=64));
    if(width===390) await click('見出し');
    await dialog.locator('.hc-outline button').filter({hasText:'地域別'}).click();
    await paper.locator('td').first().click();
    assert.match(await box.inputValue(),/^\| 地域 .*\n\| --- .*\n\| 東京 .*\n\| 大阪 .*\|$/);
    await paper.locator('li').first().click();
    assert.equal(await box.inputValue(),'- 新規のお申し込みは80件\n- 継続のお申し込みは40件');
    await paper.locator('strong').click();
    await shot(width===390?'phone-edit':'pc-edit');
    if(width===390) await dialog.locator('.hc-float').getByText('Markdown').click();
    await box.fill('申込件数は **132件** でした。');
    if(width===390) await shot('phone-sheet');
    await click('適用');
    await paper.getByText('132件').waitFor();
    await click('元に戻す');
    await paper.getByText('120件').waitFor();
    await click('やり直し');
    await paper.getByText('132件').waitFor();
    await click('プレビュー');
    assert.equal(await dialog.locator('.hc-float').isVisible(),false);
    await click('編集');
    await click('挿入');
    await dialog.locator('.hc-pop').getByText('表',{exact:true}).click();
    assert.equal(await paper.locator('table').count(),2);
    await click('元に戻す');
    await click('保存');
    await dialog.locator('.hc-diff').waitFor();
    assert.equal(saves.length,0);
    await click('保存を確定');
    await dialog.locator('.hc-bar').waitFor();
    assert.equal(saves[0].markdown,sample.replace('120件','132件'));
    assert.deepEqual(errors,[]);

  });
}
