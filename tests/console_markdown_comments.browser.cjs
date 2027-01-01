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
    if (pathname.endsWith('/deliverables')) return json({deliverables:[
      {source:'file',thread_id:'42',url:file,name:'report.markdown',content_type:'text/markdown'}]});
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
      if (body.preview) {
        const before=doc.markdown.split('\n'), after=body.markdown.split('\n');
        const at=before.findIndex((line,i)=>after[i]!==line);
        return json({diff:['--- current','+++ proposed','@@ '+(at+1)+' @@',
          ...before.slice(Math.max(0,at-2),at),'-'+before[at],'+'+after[at],...after.slice(at+1,at+3)].join('\n')});
      }
      saves.push(body);
      doc.markdown=body.markdown;
      doc.revision+='1';
      return json({revision:doc.revision});
    }
    if (pathname.endsWith('/resolve')) {
      comments[0].status='resolved';
      return json({comment:comments[0]});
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
    if(process.env.MD_SHOTS && engine==='chromium' && colorScheme==='light') {
      await page.locator('.press-work').first().waitFor({state:'hidden',timeout:10000});
      await page.screenshot({path:path.join(process.env.MD_SHOTS,name+'.png')});
    }
  };
  return {page,dialog,inner,errors,comments,doc,saves,click,shot};
}

for (const engine of engines) for (const width of [1440,390]) for (const theme of ['light','dark']) {
  test(engine+' Markdown '+width+' '+theme, async t=>{
    const {page,dialog,inner,errors,comments,saves,click,shot}=await viewer(t,engine,width,theme);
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
    if(width===390) await click('コメント');
    await shot(width===390?'phone-comments':'pc-comments');
    assert.equal(await dialog.getByText(/要素を選択|文字を選択/).count(),0);
    await click('編集');
    const cm=dialog.locator('.cm-content');
    await cm.waitFor();
    assert.equal(await dialog.locator('.hc-float,.hc-inspector').count(),0);
    assert.equal(await dialog.getByRole('button',{name:/適用|複製|削除|要素/}).count(),0);
    assert.equal(await inner.isVisible(),width===1440);
    assert.ok(await dialog.locator('.hc-top').evaluate(e=>e.scrollWidth<=e.clientWidth && e.offsetHeight<=64));
    await shot(width===390?'phone-edit':'pc-edit');
    if(width===390) await click('目次');
    await dialog.locator('.hc-outline button').filter({hasText:'地域別'}).click();
    await page.keyboard.press('End');
    await page.keyboard.insertText('（確定）');
    assert.ok((await cm.innerText()).includes('## 地域別の集計（確定）'));
    await click('元に戻す');
    assert.ok(!(await cm.innerText()).includes('（確定）'));
    await click('やり直し');
    assert.ok((await cm.innerText()).includes('（確定）'));
    await click('プレビュー');
    await inner.getByText(/地域別の集計（確定）/).waitFor();
    assert.equal(await cm.isVisible(),false);
    if(width===390) await shot('phone-preview');
    await click(width===390?'原文':'分割表示');
    await click('保存');
    await dialog.locator('.hc-diff').waitFor();
    assert.doesNotMatch(await dialog.locator('.hc-pop').innerText(), /null/);
    if(width===390) await shot('phone-sheet');
    assert.equal(saves.length,0);
    await click('保存を確定');
    await dialog.locator('.hc-bar').waitFor();
    assert.equal(saves[0].markdown,sample.replace('地域別の集計','地域別の集計（確定）'));
    assert.deepEqual(errors,[]);
  });
}

for (const engine of engines) test(engine+' Markdown inline formatting, lists, search and insertions',async t=>{
  const {page,dialog,inner,click,errors}=await viewer(t,engine,1440,'light');
  await click('編集');
  const cm=dialog.locator('.cm-content');
  await cm.click();
  await page.keyboard.press('Control+a');
  await page.keyboard.insertText('Alpha');
  const selectAll=async()=>{
    await cm.focus();
    await page.keyboard.press('Control+a');
  };
  for (const [label,expected] of [['斜体','*Alpha*'],['太字','**Alpha**'],['コード','`Alpha`'],
    ['リンク','[Alpha](https://example.org)'],['箇条書き','- Alpha'],['番号付きリスト','1. Alpha'],
    ['引用','> Alpha'],['見出し','## Alpha']]) {
    await selectAll();
    await click(label);
    if(label==='リンク') {
      await dialog.getByLabel('URL',{exact:true}).fill('https://example.org');
      await click('リンクを挿入');
    }
    if(label==='見出し') await click('見出し 2');
    assert.equal((await cm.innerText()).trim(),expected);
    await click('元に戻す');
    assert.equal((await cm.innerText()).trim(),'Alpha');
  }
  await cm.focus();
  await page.keyboard.press('End');
  await click('表');
  await click('表を挿入');
  await inner.locator('table').waitFor();
  assert.ok((await cm.innerText()).includes('Alpha'));
  await click('検索');
  await dialog.locator('.cm-search input').first().waitFor();
  assert.deepEqual(errors,[]);
});

test('Markdown entry points in conversation and deliverables respect ownership',async t=>{
  const {page,click}=await viewer(t,'chromium',1440,'light');
  await click('閉じる');
  const counts=await page.evaluate(async file=>{
    const count=el=>[...el.querySelectorAll('button')].filter(b=>b.textContent.includes('💬')).length;
    const conversation=messageNode({id:'x',kind:'agent',content:'Result',attachments:[
      {filename:'file.md',url:file.replace('.markdown','.md')},
      {filename:'upload.md',url:file.replace('/42/','/0/')},
      {filename:'file.md',url:'https://cdn.discordapp.com/file.md'}]});
    const linked=messageNode({id:'y',kind:'agent',content:'[report]('+file+')'});
    document.body.append(linked);
    ConsoleLive.linkFiles();
    await ConsoleDeliverables.load('t42');
    const files=ConsoleDeliverables.files('t42',()=>({label:'test'}));
    return [count(conversation),count(linked),count(files),ConsoleDeliverables.fileCount('t42','html')];
  },file);
  assert.deepEqual(counts,[1,1,1,0]);
});

for (const engine of engines) test(engine+' Markdown reattaches quotes after an AI edit and resolves',async t=>{
  const {page,dialog,inner,comments,doc,click,errors}=await viewer(t,engine,1440,'light');
  await inner.locator('td').first().evaluate(el=>{
    document.getSelection().selectAllChildren(el);
    el.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));
  });
  await dialog.locator('.hc-compose textarea').fill('地域名を確認');
  await click('送信');
  await dialog.locator('.hc-list article').waitFor();
  assert.equal(comments[0].anchor.exact,'東京');
  comments[0].replies.push({role:'agent',body:'更新しました'});
  comments[0].status='needs_person';
  doc.markdown='## お知らせ\n\n最新のデータです。\n\n'+sample;
  doc.revision='2';
  await inner.getByText('最新のデータです。').waitFor({timeout:10000});
  await dialog.locator('.hc-agent').getByText('更新しました').waitFor();
  assert.equal(await dialog.locator('.hc-list h3').isVisible(),false);
  await click('解決');
  await dialog.getByText('解決済み',{exact:true}).waitFor();
  assert.deepEqual(errors,[]);
  assert.equal(await page.locator('.hc-dialog iframe').count(),0);
});

test('Markdown editor has accessible controls',async t=>{
  const {page,inner,click}=await viewer(t,'chromium',1440,'light');
  await click('編集');
  await page.locator('.cm-content').waitFor();
  await page.addScriptTag({path:require.resolve('axe-core/axe.min.js')});
  const violations=await page.evaluate(async()=>{
    const result=await axe.run(document.querySelector('.hc-dialog'),{
      runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa']}});
    return result.violations.map(v=>[v.id,v.nodes.map(n=>n.target)]);
  });
  assert.deepEqual(violations,[]);
});

test('Markdown keeps the full source editable if CodeMirror is unavailable',async t=>{
  const {page,dialog,click,saves}=await viewer(t,'chromium',390,'light');
  await page.route('**/vendor-codemirror.min.js',route=>route.abort());
  await click('編集');
  const source=dialog.locator('.hc-md-input');
  assert.equal(await source.inputValue(),sample.replaceAll('\r\n','\n'));
  await source.fill('# 新しい見出し\n\n[注]: https://example.org\n');
  await source.press('Control+s');
  await click('保存を確定');
  await dialog.locator('.hc-bar').waitFor();
  assert.equal(saves[0].markdown,'# 新しい見出し\r\n\r\n[注]: https://example.org\r\n');
});

test('Markdown direct typing, Ctrl+S and reopening preserve the full document',async t=>{
  const {page,dialog,click,saves,errors}=await viewer(t,'chromium',1440,'dark');
  await click('編集');
  const cm=dialog.locator('.cm-content');
  await cm.click();
  await page.keyboard.press('Control+a');
  await page.keyboard.insertText('# Revised\n\n[ref]: https://example.org');
  await page.keyboard.press('Control+s');
  await click('保存を確定');
  await dialog.locator('.hc-bar').waitFor();
  assert.equal(saves[0].markdown,'# Revised\r\n\r\n[ref]: https://example.org');
  await click('編集');
  await cm.waitFor();
  assert.ok((await cm.innerText()).includes('[ref]: https://example.org'));
  assert.deepEqual(errors,[]);
});

for (const engine of engines) test(engine+' Markdown streams the AI draft until the reply replaces it',async t=>{
  const {dialog,inner,comments,click,errors,shot}=await viewer(t,engine,1440,'light');
  await inner.locator('td').first().evaluate(el=>{
    document.getSelection().selectAllChildren(el);
    el.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));
  });
  await dialog.locator('.hc-compose textarea').fill('地域名を確認');
  await click('送信');
  await dialog.locator('.hc-list article').waitFor();
  Object.assign(comments[0],{activity:'thinking',draft:'表を確認します'});
  const live=dialog.locator('.hc-live');
  await live.getByText('表を確認します').waitFor();
  assert.match(await live.innerText(),/AI（書いています）/);
  comments[0].draft='表を確認します。\n\n東京の行を直しています';
  await live.getByText('東京の行を直しています').waitFor();
  const card = dialog.locator('.hc-list article').first();
  const top = async sel => (await card.locator(sel).first().boundingBox()).y;
  // The state and the draft sit under the discussion, right above the reply box.
  assert.ok(await top('.hc-messages:not(.hc-live)') < await top('.hc-live'));
  assert.ok(await top('.hc-live') < await top('.hc-chip'));
  assert.ok(await top('.hc-chip') < await top('textarea'));
  await card.locator('textarea').scrollIntoViewIfNeeded();
  assert.ok(await card.locator('.hc-chip').evaluate(e => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }));
  await shot('markdown-comment-draft');
  comments[0].replies.push({role:'agent',body:'東京の行を直しました'});
  Object.assign(comments[0],{status:'needs_person',activity:undefined,draft:undefined});
  await dialog.locator('.hc-messages:not(.hc-live) .hc-agent').getByText('東京の行を直しました').waitFor();
  assert.equal(await live.isHidden(),true);
  await shot('markdown-comment-reply');
  assert.deepEqual(errors,[]);
});
