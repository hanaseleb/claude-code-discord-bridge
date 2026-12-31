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
      if (body.preview) return json({diff:'-'+doc.markdown+'\n+'+body.markdown});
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

for (const engine of engines) test(engine+' Markdown formatting, insertions and search',async t=>{
  const {page,dialog,inner,click,errors,saves}=await viewer(t,engine,1440,'light');
  await click('編集');
  await inner.locator('p[data-block]').first().click();
  const box=dialog.locator('.hc-source textarea');
  const select=async text=>{
    await box.evaluate((el,text)=>{
      const at=el.value.indexOf(text);
      if(at<0) throw Error('missing '+text+' in '+el.value);
      el.focus();
      el.setSelectionRange(at,at+text.length);
      el.dispatchEvent(new Event('select'));
    },text);
  };
  for (const [label,expected] of [['強調','*申込*'],['太字','**申込**'],['コード','`申込`'],['リンク','[申込](https://example.org)']]) {
    await select('申込');
    await click(label);
    if(label==='リンク') {
      await dialog.getByLabel('URL',{exact:true}).fill('https://example.org');
      await click('リンクを追加');
    }
    assert.ok((await box.inputValue()).startsWith(expected));
    await select(expected);
    await click('解除');
    assert.ok((await box.inputValue()).startsWith('申込'));
  }
  for(const [label,source] of [['段落','新しい段落'],['箇条書き','- 項目 1'],['番号付きリスト','1. 項目 1']]) {
    await click('挿入');
    await dialog.locator('.hc-pop').getByText(label,{exact:true}).click();
    assert.ok((await box.inputValue()).startsWith(source));
    await click('元に戻す');
  }
  await click('検索');
  await dialog.getByLabel('検索する文字').fill('件');
  await dialog.getByLabel('置換後の文字').fill('人');
  await click('すべて置換');
  await click('完了');
  await click('保存');
  await click('保存を確定');
  await dialog.locator('.hc-bar').waitFor();
  assert.equal(saves[0].markdown,sample.replaceAll('件','人'));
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
  await click('要素を選択');
  await inner.locator('td').first().click();
  await dialog.locator('.hc-compose textarea').fill('地域名を確認');
  await click('送信');
  await dialog.locator('.hc-list article').waitFor();
  assert.equal(comments[0].anchor.tag,'td');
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

test('Markdown inspector has accessible controls',async t=>{
  const {page,inner,click}=await viewer(t,'chromium',1440,'light');
  await click('編集');
  await inner.locator('p[data-block]').first().click();
  await page.addScriptTag({path:require.resolve('axe-core/axe.min.js')});
  const violations=await page.evaluate(async()=>{
    const result=await axe.run(document.querySelector('.hc-dialog'),{
      runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa']}});
    return result.violations.map(v=>[v.id,v.nodes.map(n=>n.target)]);
  });
  assert.deepEqual(violations,[]);
});
