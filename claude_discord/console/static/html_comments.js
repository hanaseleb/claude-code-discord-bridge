// Only the document and anchor metadata cross into the sandbox.
"use strict";
window.ConsoleHtmlComments = (() => {
  const enabled = () => Boolean(window.ConsoleDevPreview?.enabled("html_comments"));
  const tr = (jp, en) => document.documentElement.lang === "ja" ? jp : en;
  const btn = (text, onclick) => h("button", { type: "button", class: "btn", text, onclick });
  const endpoint = "/html-comments";
  let settings;

  function owner(path) {
    const match = typeof path === "string" && /^\/console\/api\/files\/([1-9]\d{0,18})\/[0-9a-f]{32}\/([^/?#]+)$/.exec(path);
    if (!match || BigInt(match[1]) >= 2n ** 63n) return null;
    try {
      const name = decodeURIComponent(match[2]);
      return !/[/\\\x00-\x1f]/.test(name) && /\.(?:html?|md|markdown)$/i.test(name) ? "t" + match[1] : null;
    } catch { return null; }
  }

  function button(path, name, attachments) {
    if (!enabled() || !owner(path)) return null;
    const action = btn("💬 " + tr("コメント", "Comments"), () => open(path, name, attachments));
    action.title = name;
    return action;
  }

  // Deep links can render before the preview settings arrive.
  function attachment(path, name, attachments) {
    if (!owner(path)) return null;
    if (enabled()) return button(path, name, attachments);
    const slot = h("span", { hidden: true });
    (settings ||= window.ConsoleDevPreview.load().catch(() => {})).then(() => {
      slot.replaceWith(button(path, name, attachments) || "");
    });
    return slot;
  }

  const within = (s, max) => typeof s === "string" && s.length <= max * 2 && [...s].length <= max;
  function selection(type, anchor) {
    if (type === "select" && anchor?.kind === "text") {
      const { exact, prefix = "", suffix = "", start } = anchor;
      if (within(exact, 1000) && exact.trim() && within(prefix, 64) && within(suffix, 64) &&
          Number.isSafeInteger(start) && start >= 0) return { kind: "text", exact, prefix, suffix, start };
    }
    if (type === "pick" && anchor?.kind === "element") {
      const { selector, tag, text = "", box } = anchor;
      if (within(selector, 500) && selector.trim() && within(tag, 32) && tag.trim() && within(text, 200) &&
          Array.isArray(box) && box.length === 4 && [...box].every(n => Number.isFinite(n) && n >= 0 && n <= 1)) {
        return { kind: "element", selector, tag, text, box: [...box] };
      }
    }
    return null;
  }

  function quote(anchor) {
    // Keep selectors, source tags and old document-level script snippets out of the discussion.
    let text;
    if (anchor.kind === "text") text = [...anchor.exact].slice(0, 200).join("");
    else if (["html", "body", "head"].includes(anchor.tag)) text = tr("ページ全体", "Whole page");
    else text = anchor.text || (["img","svg","canvas"].includes(anchor.tag)
      ? tr("画像", "Image") : tr("選択した部分", "Selected area"));
    return h("blockquote", { text });
  }

  const escapeText = text => text.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
  function safeLink(raw) {
    const url = raw.trim();
    if (!url || /[\x00-\x1f\x7f\\]/.test(url) || url.startsWith("//")) return false;
    if (!url.split(/[/?#]/,1)[0].includes(":")) return true;
    try {
      const parsed = new URL(url);
      return (/^https?:\/\/[^/]/i.test(url) && Boolean(parsed.hostname)) ||
        (/^mailto:[^/]/i.test(url) && Boolean(parsed.pathname));
    } catch { return false; }
  }

  // A slot always refers to one original element. Moving or cloning changes its
  // contents; untouched gaps, quotes, script bodies and image URLs stay literal.
  function draft(tree) {
    const nodes = new Map(), places = new Map(), typing = [];
    let serial = -1;
    function prepare(parts) {
      return parts.map(item => {
        if (typeof item === "string") return item;
        item.parts = prepare(item.parts);
        item.initial = item.attrs || {};
        item.attrs = {...item.initial};
        item.originalOpening = item.opening;
        return {id:item.id, items:[item]};
      });
    }
    const root = prepare(tree);
    const render = parts => parts.map(p => typeof p === "string" ? p :
      p.items.map(n => n.opening + render(n.parts) + n.closing).join("")).join("");
    function index(parts,parent=null) {
      const siblings = [];
      for (const slot of parts) if (typeof slot !== "string") {
        for (const node of slot.items) {
          if (!node.tag) { index(node.parts,parent); continue; }
          nodes.set(node.id,node);
          places.set(node,{slot,siblings,parent});
          siblings.push(node);
          index(node.parts,node);
        }
      }
    }
    index(root);
    for (const n of nodes.values()) {
      if (n.closing && n.parts.length === 1 && !n.parts[0].includes("<")) typing.push(n.id);
    }
    function neighbor(node, offset) {
      const {siblings} = places.get(node);
      return siblings[siblings.indexOf(node)+offset];
    }
    function change(node, op, html) {
      const {slot} = places.get(node);
      const at = slot.items.indexOf(node);
      const message = {id:node.id,op};
      if (op==="unwrap") {
        // Keep the source slot as a transparent container when removing an inline tag.
        node.opening=node.closing=node.tag="";
      }
      else if (op === "html" || op === "text") {
        delete node.replacement;
        node.parts = [html];
        message.html = html;
      } else if (op === "duplicate") {
        const copy = structuredClone(node);
        message.ids = {};
        function rename(n) {
          message.ids[n.id] = n.id = serial--;
          for (const p of n.parts) if (typeof p !== "string") p.items.forEach(rename);
        }
        rename(copy);
        slot.items.splice(at+1,0,copy);
      } else if (op === "remove") slot.items.splice(at,1);
      else {
        const other = neighbor(node,op === "up" ? -1 : 1);
        const target = places.get(other).slot;
        const to = target.items.indexOf(other);
        target.items[to] = node;
        slot.items[at] = other;
        target.dirty = true;
        message.other = other.id;
      }
      slot.dirty = true;
      if (op !== "text") {
        nodes.clear();
        places.clear();
        index(root);
      }
      return message;
    }
    function element(tag, contents, href) {
      const attr = href ? ' href="' + escapeText(href).replaceAll('"',"&quot;") + '"' : "";
      const parts = typeof contents === "string" ? [contents] :
        contents.flatMap(n => ["",{id:n.id,items:[n]}]).concat("");
      return {id:serial--, tag, opening:"<"+tag+attr+">", parts, closing:"</"+tag+">"};
    }
    function insert(node,tag,rows,cols) {
      const many = (n,build) => Array.from({length:n},(_,i)=>build(i+1));
      let added;
      if (tag === "p") added = element(tag,tr("新しい段落","New paragraph"));
      else if (tag === "table") {
        const body = many(rows,r=>element("tr",many(cols,c=>element("td",r+"–"+c))));
        added = element(tag,[element("tbody",body)]);
      } else added = element(tag,many(3,i=>element("li",tr("項目 ","Item ")+i)));
      const {slot} = places.get(node);
      slot.items.splice(slot.items.indexOf(node)+1,0,added);
      slot.dirty = true;
      index(root);
      const ids = [];
      function collect(n) {
        ids.push(n.id);
        for (const part of n.parts) if (typeof part !== "string") part.items.forEach(collect);
      }
      collect(added);
      return {op:"insert",tag,rows,cols,id:node.id,html:added.opening+render(added.parts)+added.closing,ids};
    }
    function format(node,range,tag,href) {
      const {start,end,text,child} = range;
      const at = 2 * child;
      const raw = node.parts[at];
      if (typeof raw !== "string" || raw.includes("<") || !Number.isInteger(child) ||
          !Number.isInteger(start) || !Number.isInteger(end) || start < 0 ||
          typeof text !== "string" || start >= end || end > text.length) return;
      // Decode entities only in a literal text run. Never accept markup from the frame.
      const decoder = document.createElement("textarea");
      decoder.innerHTML = raw;
      if (decoder.value !== text) return;
      const wrapper = element(tag,escapeText(text.slice(start,end)),href);
      node.parts.splice(at,1,escapeText(text.slice(0,start)),{id:wrapper.id,items:[wrapper]},escapeText(text.slice(end)));
      places.get(node).slot.dirty = true;
      index(root);
      return {op:"format",id:node.id,wrapper:wrapper.id,range,tag,href};
    }
    function patches() {
      const result = [];
      function visit(parts) {
        for (const p of parts) if (typeof p !== "string") {
          if (p.dirty) result.push([p.id,render([p])]);
          else {
            const n=p.items[0], update={};
            if (n.fields) update.attrs=n.fields;
            if (n.replacement!=null) update.text=n.replacement;
            if (Object.keys(update).length) result.push([p.id,update]);
            visit(n.parts);
          }
        }
      }
      visit(root);
      return result;
    }
    function ancestors(node) {
      const path=[];
      for (let n=node;n;n=places.get(n)?.parent) if (n.id>=0 && n.tag) path.unshift(n);
      return path;
    }
    return {nodes,typing,neighbor,render,change,insert,format,patches,ancestors};
  }

  function open(path, name, attachments) {
    const thread = owner(path);
    if (!enabled() || !thread) return;
    const markdown = /\.(?:md|markdown)$/i.test(decodeURIComponent(path));
    const cards = new Map();
    let frame, acknowledge, ready = false, mode = "text", ratio = 0, restore, timer, revision = "", writes = 0;
    let overlay;
    const inner = () => markdown ? frame : frame?.contentWindow;
    const send = data => markdown ? overlay?.command(data) : inner()?.postMessage(data, "*");
    const stage = h("div", { class: "hc-stage" });
    const lost = h("h3", { text: tr("場所が分からなくなったコメント", "Lost their place"), hidden: true });
    const list = h("div", { class: "hc-list" }, lost);
    const compose = h("div", { class: "hc-compose", hidden: true });
    const side = h("div", { class: "hc-side" }, compose, list);
    const error = h("div", { class: "hc-error", role: "alert" });
    const toggle = btn(tr("コメント", "Comments"), () => show(!side.classList.contains("shown")));
    toggle.classList.add("hc-toggle");
    const text = btn(tr("文字を選択", "Select text"), () => setMode("text"));
    const pick = btn(tr("要素を選択", "Pick element"), () => setMode("pick"));
    let model, port, selected, saving = false, dirty = false, original = "", generation = 0;
    const edit = btn(tr("編集","Edit"), startEdit);

    edit.disabled = true;
    let history = [], range, requestNumber = 0;
    const pop = h("dialog",{class:"hc-pop"});
    const dismiss = () => pop.close();
    function popup(title,...content) {
      pop.replaceChildren(h("div",{class:"hc-actions"},h("strong",{text:title}),
        btn(tr("閉じる","Close"),dismiss)),...content);
      pop.setAttribute("aria-label",title);
      if (!pop.open) pop.showModal();
      pop.scrollTop = 0;
    }
    const bold = btn(tr("太字","Bold"),()=>format("strong"));
    const emphasis = btn(tr("強調","Emphasis"),()=>format("em"));
    const link = btn(tr("リンク","Link"),()=>format("a"));
    const add = btn(tr("挿入","Insert"),insertMenu);
    const versions = btn(tr("履歴","History"),showHistory);
    const styles = h("div",{class:"hc-tools",hidden:true},emphasis,bold,link);
    function selectionChanged(value,insideLink=false) {
      range = value;
      link.disabled = !value || insideLink;
      bold.disabled=emphasis.disabled=code.disabled=!value;
      if (markdown) clear.disabled=!value;
      styles.hidden=false;
    }
    function format(tag) {
      if (!range || !selected || (tag==="a" && link.disabled)) return;
      const target=selected, chosen=range;
      const url=h("input",{type:"url","aria-label":"URL",placeholder:"https://…"});
      const warning=h("div",{class:"hc-error",role:"alert"});
      function apply() {
        const href = url.value.trim();
        if (tag==="a" && !safeLink(href)) {
          warning.textContent=tr("URLが無効です。http、https、mailto、#、相対パスを指定してください","Invalid URL. Use http, https, mailto, # or a relative path.");
          return;
        }
        dismiss();
        if (target!==selected) return;
        if (markdown) return formatMarkdown(chosen,tag,href);
        if (box.value!==original) return;
        const msg=model.format(target,chosen,tag,href);
        if (!msg) {
          hint.textContent=tr("同じ要素内の文字を選び直してください","Reselect text within one element");
          return;
        }
        dirty=true;
        record(msg);
        choose(target);
      }
      if (tag!=="a") return apply();
      popup(tr("リンク先","Link URL"),url,warning,btn(tr("リンクを追加","Add link"),apply));
      url.focus();
    }
    function insertMenu(direct) {
      if (!selected) return;
      const number = (name,value) => h("input",{type:"number",min:1,max:20,value,"aria-label":name});
      const rows=number(tr("行","Rows"),3), cols=number(tr("列","Columns"),2);
      const warning=h("div",{class:"hc-error",role:"alert"});
      function insert(tag) {
        if (tag==="table" && ![rows,cols].every(n=>Number.isInteger(n.valueAsNumber) &&
            n.valueAsNumber>=1 && n.valueAsNumber<=20)) {
          warning.textContent=tr("行・列は1〜20の整数です","Use 1–20 rows and columns");
          return;
        }
        dismiss();
        if (!applySource()) return;
        if (!selected) return;
        if (markdown) return applyMarkdown(model.change(selected,"insert",
          model.insert(tag,rows.valueAsNumber,cols.valueAsNumber)));
        const msg=model.insert(selected,tag,rows.valueAsNumber,cols.valueAsNumber);
        dirty=true;
        record(msg);
        controls();
      }
      if (typeof direct==="string") return insert(direct);
      popup(tr("選択要素の後ろに挿入","Insert after selection"),
        h("div",{class:"hc-insert"},btn(tr("段落","Paragraph"),()=>insert("p")),
          btn(tr("箇条書き","Bulleted list"),()=>insert("ul")),
          btn(tr("番号付きリスト","Numbered list"),()=>insert("ol"))),
        h("div",{class:"hc-insert"},h("label",{},tr("行","Rows"),rows),"×",
          h("label",{},tr("列","Columns"),cols),btn(tr("表","Table"),()=>insert("table"))),warning);
    }
    function showHistory() {
      popup(tr("保存前の版（最新20件）","Previous versions (latest 20)"),
        h("div",{class:"hc-versions"},...history.map(v=>btn(
          new Date(v.time).toLocaleString()+" · "+v.size.toLocaleString()+" B",
          ()=>preview({version:v.id})))));
    }
    async function preview(action) {
      if (saving) return;
      if (!action && !applySource()) return;
      const body={path,revision,...action};
      if (markdown && !action) body.markdown=model.source;
      else if (!action) {
        const patches=model.patches();
        if (patches.length) body.patches=patches;
        if (changedCSS.size) body.styles=[...changedCSS].sort((a,b)=>a[0]-b[0]);
        if (!body.patches && !body.styles) { dirty=false; controls(); return; }
      }
      const title=action ? tr("現在の版 → 復元後","Current → restored") : tr("元ファイル → 保存後","Current → proposed");
      const epoch=generation, request=++requestNumber;
      popup(title,h("p",{text:tr("差分を取得中…","Loading changes…")}));
      try {
        const data=await api(endpoint+"/edit",{method:"POST",body:{...body,preview:true}});
        if (request!==requestNumber || epoch!==generation || !pop.open || pop.getAttribute("aria-label")!==title) return;
        const confirm=btn(action ? tr("この版に戻す","Restore") : tr("保存を確定","Confirm save"),
          ()=>persist(body,!!action));
        confirm.disabled=!data.diff;
        popup(title,h("pre",{class:"hc-diff",text:data.diff || tr("変更なし","No changes")}),
          data.truncated ? h("p",{text:tr("大きな差分のため最初の変更付近のみ表示します","Showing the first change only")}) : null,
          action && pending() ? h("p",{text:tr("復元すると未保存の変更は破棄されます","Restoring discards unsaved changes")}) : null,
          confirm);
      } catch (err) {
        if (request===requestNumber && epoch===generation && pop.open) { dismiss(); error.textContent=err.message; }
      }
    }
    async function persist(body,revert) {
      if (saving || (revert && !discard())) return;
      dismiss();
      saving = true;
      controls();
      editingBar.inert = workspace.inert = true;
      try {
        await api(endpoint+"/edit",{method:"POST",body});
        leave(true);
      } catch (err) {
        error.textContent = err.message;
      } finally {
        saving = editingBar.inert = workspace.inert = false;
        controls();
      }
    }
    const save = btn(tr("保存","Save"), () => preview(null));
    const undo = btn(tr("直前の版に戻す","Undo"), () => preview({undo:true}));
    const back = btn(tr("コメントに戻る","Back to comments"), () => leave(false));
    const up = btn("↑", () => change("up"));
    const down = btn("↓", () => change("down"));
    up.setAttribute("aria-label","↑");
    down.setAttribute("aria-label","↓");
    up.title = tr("上へ","Move up");
    down.title = tr("下へ","Move down");
    const crumbs=h("div",{class:"hc-path",hidden:true});
    let present, leaves, sheets=[], tab="";
    const changedCSS=new Map();
    const extra=h("div",{class:"hc-side hc-extra",hidden:true});
    const cssTab=btn("CSS",()=>display("css"));
    const searchTab=btn(tr("検索","Find"),()=>{ if (previewing) viewMode(false); display("find"); });
    const field=label=>h("input",{"aria-label":label,placeholder:label,"data-ephemeral":"",autocomplete:"off"});
    function attributes() {
      inspector.replaceChildren();
      if (!selected?.attrs || selected.id<0) return;
      const node=selected, epoch=generation;
      const id=field("id"), classes=field("class"), warning=h("span",{role:"alert"});
      id.value=node.attrs.id || "";
      classes.value=node.attrs.class || "";
      const names=new Set(), ids=new Set();
      for (const other of model.nodes.values()) {
        if (other!==node && other.attrs?.id) ids.add(other.attrs.id);
        for (const name of other.attrs?.class?.split(/\s+/) || []) if (name) names.add(name);
      }
      const chips=h("div",{class:"hc-chips"});
      const submit=btn(tr("属性を適用","Apply attributes"),async()=>{
        const attrs={id:id.value,class:classes.value}, fields={};
        for (const key of ["id","class"]) if (attrs[key] !== (node.initial[key] || "")) fields[key]=attrs[key];
        const modified=Object.keys(fields).length>0;
        submit.disabled=true;
        try {
          const result=modified ? await api(endpoint+"/edit",{method:"POST",body:{path,revision,opening:[node.id,fields]}}) : null;
          if (generation!==epoch || selected!==node || !inspector.contains(submit)) return;
          node.fields=modified ? fields : null;
          node.opening=result?.opening ?? node.originalOpening;
          opening.textContent=node.opening;
          const delta={};
          for (const key of ["id","class"]) if (attrs[key] !== (node.attrs[key] || "")) delta[key]=attrs[key];
          node.attrs=attrs;
          record({op:"attrs",id:node.id,attrs:delta,fields:node.fields,opening:node.opening});
          dirty=model.patches().length>0;
          controls();
          validate();
        } catch (err) { warning.textContent=err.message; submit.disabled=false; }
      });
      function validate() {
        const invalid=/['"<>\x00-\x1f\x7f-\x9f]/.test(id.value+classes.value) || /\s/.test(id.value);
        warning.textContent=invalid ? tr("属性値を確認してください","Invalid attribute value") :
          ids.has(id.value) ? tr("このidは使用済みです","ID already used") : "";
        submit.disabled=invalid || (id.value===(node.attrs.id||"") && classes.value===(node.attrs.class||""));
        const active=new Set(classes.value.split(/\s+/));
        for (const chip of chips.children) chip.setAttribute("aria-pressed",active.has(chip.textContent));
      }
      for (const name of names) chips.append(btn(name,()=>{
        const parts=new Set(classes.value.split(/\s+/).filter(Boolean));
        if (!parts.delete(name)) parts.add(name);
        classes.value=[...parts].join(" ");
        validate();
      }));
      for (const chip of chips.children) chip.setAttribute("aria-label",chip.textContent);
      id.oninput=classes.oninput=validate;
      validate();
      id.placeholder=tr("なし","None");
      classes.placeholder=tr("スペース区切り","Space separated");
      inspector.append(h("div",{class:"hc-pair"},h("label",{},tr("タグ","Tag"),
        h("input",{readonly:true,value:node.tag})),h("label",{},"ID",id)),
        h("label",{},"class",classes),chips,warning,submit);
    }
    const block=h("select",{"aria-label":tr("スタイルブロック","Style block")});
    const source=h("textarea",{"aria-label":tr("CSSを編集","CSS source"),"data-ephemeral":"",spellcheck:"false",rows:16});
    const invalidCSS=h("div",{role:"alert"});
    block.onchange=()=>{ source.value=changedCSS.get(+block.value) ?? sheets[+block.value]; };
    source.oninput=()=>{
      const index=+block.value, css=source.value;
      block.disabled=/<\/style|\x00/i.test(css);
      invalidCSS.textContent=block.disabled ? tr("CSSに終了タグやヌル文字は使えません","Invalid CSS: closing tag or null") : "";
      if (!block.disabled) {
        if (css===sheets[index]) changedCSS.delete(index);
        else changedCSS.set(index,css);
        record({op:"css",index,css});
      }
      controls();
    };
    const query=field(tr("検索する文字","Find text")), replacement=field(tr("置換後の文字","Replace with"));
    const count=h("span",{role:"status"});
    let current=0;
    function find(step=0,replace="") {
      const needle=query.value, decoder=document.createElement("textarea");
      const groups=[];
      let total=0;
      if (needle) for (const node of model.nodes.values()) {
        const raw=markdown ? node.raw : node.parts[0];
        if (!markdown && (!leaves.has(node.id) || node.parts.length!==1 || typeof raw!=="string" || raw.includes("<"))) continue;
        if (!markdown) decoder.innerHTML=raw;
        const text=markdown ? raw : decoder.value;
        let hits=0;
        for (let pos=text.indexOf(needle);pos>=0;pos=text.indexOf(needle,pos+needle.length)) hits++;
        if (hits) groups.push({node,text,first:total,hits});
        total+=hits;
      }
      current=total ? (current+step+total)%total : 0;
      count.textContent=(total ? current+1 : 0)+" / "+total;
      if (markdown) frame.querySelector(".hc-match")?.classList.remove("hc-match");
      if (!total) { port?.postMessage({op:"locate"}); return; }
      const match=groups.find(g=>current<g.first+g.hits);
      let start=-needle.length;
      for (let i=match.first;i<=current;i++) start=match.text.indexOf(needle,start+needle.length);
      const end=start+needle.length;
      if (!replace) {
        if (markdown) {
          match.node.element.classList.add("hc-match");
          match.node.element.scrollIntoView({block:"center"});
        } else port.postMessage({op:"locate",id:match.node.id,text:match.text,start,end});
        return;
      }
      const value=replacement.value, all=replace==="all";
      if ((all ? total : 1)*value.length>10*1024*1024) {
        count.textContent=tr("置換後のサイズが大きすぎます","Replacement too large");
        return;
      }
      if (markdown) {
        const {node,text}=match;
        if (all) applyMarkdown(model.replaceAll(groups,needle,value));
        else applyMarkdown(model.change(node,"edit",text.slice(0,start)+value+text.slice(end)));
        return find();
      }
      const values=[];
      for (const {node,text} of all ? groups : [match]) {
        const next=all ? text.replaceAll(needle,()=>value) : text.slice(0,start)+value+text.slice(end);
        if (text===next) continue;
        node.parts=[escapeText(next)];
        node.replacement=next;
        values.push([node.id,next]);
      }
      if (values.length) {
        record({op:"replace",values});
        dirty=true;
        choose(selected);
      }
      find();
    }
    query.oninput=()=>{ current=0; find(); };
    query.onkeydown=e=>{ if (e.key==="Enter" && !e.isComposing) find(e.shiftKey ? -1 : 1); };
    function display(next) {
      if (block.disabled || !applySource()) return;
      if (tab==="find" && next!=="find") {
        if (markdown) frame.querySelector(".hc-match")?.classList.remove("hc-match");
        else port.postMessage({op:"locate"});
      }
      tab=next;
      selectionChanged(null);
      panel.hidden=!!tab;
      elements.setAttribute("aria-pressed",!tab);
      right.classList.toggle("open",!!tab || right.classList.contains("open"));
      extra.hidden=!tab;
      extra.classList.toggle("shown",!!tab);
      cssTab.setAttribute("aria-pressed",tab==="css");
      searchTab.setAttribute("aria-pressed",tab==="find");
      if (!tab) return;
      const done=btn(tr("完了","Done"),()=>{
        closeSheet();
      });
      if (tab==="css") {
        extra.replaceChildren(h("div",{class:"hc-actions"},block,done),invalidCSS,source);
        block.onchange();
      } else {
        extra.replaceChildren(h("div",{class:"hc-actions"},count,done),query,
          h("div",{class:"hc-actions"},btn(tr("前へ","Previous"),()=>find(-1)),btn(tr("次へ","Next"),()=>find(1))),
          replacement,h("div",{class:"hc-actions"},btn(tr("置換","Replace"),()=>find(0,"one")),
            btn(tr("すべて置換","Replace all"),()=>find(0,"all"))));
        query.focus();
        find();
      }
    }

    const narrow=matchMedia("(max-width:1023px)");
    const action=(symbol,label,fn)=>{
      const button=btn(symbol,fn);
      button.title=label;
      button.setAttribute("aria-label",label);
      return button;
    };
    const hint = h("span",{role:"status",class:"hc-hint"});
    const inspector=h("div",{class:"hc-fields"});
    const attr=action("",tr("属性","Attributes"),()=>openSheet(false));
    const markup=btn(markdown?"Markdown":"HTML",()=>openSheet(true));
    const tools=h("div",{class:"hc-float",hidden:true},attr,up,down,
      btn(tr("複製","Duplicate"),()=>change("duplicate")),markup,btn(tr("削除","Delete"),()=>change("remove")));
    const opening=h("code"), closing=h("code");
    const box=h("textarea",{"data-ephemeral":"",spellcheck:"false",rows:10,
      "aria-label":markdown ? tr("Markdownを編集","Edit Markdown") : tr("タグの内側のHTMLを編集","Edit HTML between the tags")});
    const apply=btn(tr("適用","Apply"),applySource);
    const pretty=btn(tr("整形","Format HTML"),()=>{
      // Only indent whitespace between block siblings. Preserve text, inline and raw content.
      const block=/^(?:address|article|aside|blockquote|div|footer|header|h[1-6]|main|nav|ol|ul|li|p|section|table|thead|tbody|tr|td|th)$/;
      const template=document.createElement("template");
      template.innerHTML=box.value;
      function indent(parent,depth) {
        const children=Array.from(parent.children);
        if (depth>50 || !children.length || children.some(el=>!block.test(el.localName)) ||
            Array.from(parent.childNodes).some(n=>n.nodeType!==1 && (n.nodeType!==3 || n.data.trim()))) return;
        parent.replaceChildren();
        for (const child of children) {
          indent(child,depth+1);
          parent.append("\n"+"  ".repeat(depth),child);
        }
        parent.append("\n"+"  ".repeat(Math.max(0,depth-1)));
      }
      if (template.innerHTML!==box.value || !template.content.children.length) {
        hint.textContent=tr("本文や属性の表記を保つため整形を省略しました","Formatting skipped to preserve literal text or attributes");
        return;
      }
      indent(template.content,0);
      if (template.innerHTML===box.value) return;
      box.value=template.innerHTML.trim();
      controls();
    });
    const cancelBox=btn(tr("キャンセル","Cancel"),()=>{
      box.value=original;
      error.textContent="";
      closeSheet();
      controls();
    });
    const codeArea=h("div",{class:"hc-codearea"},
      h("div",{class:"hc-actions"},h("b",{text:markdown ? tr("選択範囲の原文","Block source") : tr("選択要素のHTML","Selection HTML")}),pretty,apply),
      h("div",{class:"hc-code"},opening,box,closing),cancelBox);
    const panel=h("div",{class:"hc-side hc-source"},hint,crumbs,inspector,codeArea);
    const elements=btn(markdown ? "Markdown" : tr("要素 / HTML","Element / HTML"),()=>openSheet(false));
    const tabs=h("div",{class:"hc-tabs"},elements,cssTab,action("×",tr("パネルを閉じる","Close panel"),closeSheet));
    const right=h("aside",{class:"hc-inspector"},tabs,panel,extra);
    function closeSheet() {
      if (block.disabled) {
        block.onchange();
        block.disabled=false;
        invalidCSS.textContent="";
        controls();
      }
      right.classList.remove("open");
      if (tab && !block.disabled) display("");
    }
    function openSheet(code) {
      if (!model) return;
      if (tab) display("");
      if (tab) return;
      nav.classList.remove("open");
      right.classList.add("open");
      if (code) { box.focus({preventScroll:true}); codeArea.scrollIntoView({block:"nearest"}); }
      else panel.scrollTop=0;
    }
    const filter=h("input",{type:"search",placeholder:tr("見出しを絞り込む","Filter headings"),"aria-label":tr("絞り込み","Filter")});
    const outline=h("div",{class:"hc-outline"});
    const nav=h("nav",{class:"hc-nav"},h("div",{class:"hc-actions"},h("strong",{text:tr("見出し","Headings")}),
      action("×",tr("閉じる","Close headings"),()=>nav.classList.remove("open"))),filter,outline);
    function headings() {
      if (!model) return;
      const q=filter.value.toLowerCase(), frag=document.createDocumentFragment();
      const decoder=document.createElement("template");
      let i=0;
      for (const n of model.nodes.values()) {
        if (!(markdown ? /^h[1-6]$/ : /^h[1-3]$/).test(n.tag)) continue;
        if (!markdown && n.id>=0 && !present?.has(n.id)) continue;
        if (!markdown) decoder.innerHTML=model.render(n.parts);
        const label=(markdown ? n.element : decoder.content).textContent.trim().slice(0,160) || n.tag;
        i++;
        if (!label.toLowerCase().includes(q)) continue;
        const item=btn(label,()=>{
          if (!markdown && !applySource()) return;
          nav.classList.remove("open");
          if (markdown) selectMarkdown(n,true);
          else port?.postMessage({op:"select",id:n.id,center:true});
        });
        item.dataset.level=n.tag[1];
        item.dataset.num=String(i).padStart(2,"0");
        item.title=label;
        if (n===selected) item.setAttribute("aria-current","true");
        frag.append(item);
      }
      if (!frag.childNodes.length) frag.append(h("p",{text:q?tr("該当なし","No matches"):tr("見出しなし","No headings")}));
      outline.replaceChildren(frag);
    }
    filter.oninput=headings;
    const navButton=action("☰",tr("見出し","Headings"),()=>{
      if (previewing) viewMode(false);
      if (narrow.matches) {
        right.classList.remove("open");
        nav.classList.toggle("open");
      } else dialog.classList.toggle("hc-no-nav");
    });
    const badge=h("span",{class:"hc-badge",role:"status"});
    const editMode=btn(tr("編集","Edit"),()=>viewMode(false));
    const previewMode=btn(tr("プレビュー","Preview"),()=>viewMode(true));
    const modes=h("div",{class:"hc-modes"},editMode,previewMode);
    let zoom=100, previewing=false, rect=null;
    const scale=action("100%",tr("等倍","Actual size"),()=>magnify(100));
    const zoomer=h("div",{class:"hc-zoom"},action("−",tr("縮小","Zoom out"),()=>magnify(zoom-10)),
      scale,action("＋",tr("拡大","Zoom in"),()=>magnify(zoom+10)));
    function magnify(value) {
      zoom=Math.min(200,Math.max(50,value));
      scale.textContent=zoom+"%";
      scale.setAttribute("aria-label",scale.textContent+" · "+scale.title);
      stage.style.setProperty("--scale",String(zoom/100));
      positionTools();
    }
    function viewMode(on) {
      if (on && (!applySource() || block.disabled)) return;
      if (on) {
        nav.classList.remove("open");
        closeSheet();
      }
      previewing=on;
      dialog.classList.toggle("hc-preview",on);
      editMode.setAttribute("aria-pressed",!on);
      previewMode.setAttribute("aria-pressed",on);
      port?.postMessage({op:"preview",on,id:selected?.id});
      if (!on) positionTools();
      closeMenu();
    }
    function positionTools() {
      if (markdown && frame && selected) {
        const bounds=selected.element.getBoundingClientRect(), parent=frame.getBoundingClientRect();
        rect={top:bounds.top-parent.top,bottom:bounds.bottom-parent.top,right:bounds.right-parent.left};
      }
      if (!frame || !selected || !rect || previewing) return;
      const f=frame.getBoundingClientRect(), k=f.width/frame.offsetWidth;
      const top=f.top+rect.top*k, bottom=f.top+rect.bottom*k;
      const w=tools.offsetWidth, h=tools.offsetHeight;
      const x=Math.max(f.left+4, Math.min(f.right-w-4,f.left+rect.right*k-w));
      // At the top, a bar below a short line would intercept the next paragraph.
      const y=markdown && narrow.matches && bottom+h+12<f.bottom ? f.bottom-h-12 :
        top-f.top>=h*2+8 ? top-h-9 : bottom+h+12<f.bottom ? f.bottom-h-12 : f.top+5;
      tools.style.visibility=bottom<f.top || top>f.bottom ? "hidden":"visible";
      tools.style.left=Math.min(innerWidth-w-4,Math.max(4,x))+"px";
      tools.style.top=Math.max(f.top+4,y)+"px";
    }
    const resize=new ResizeObserver(positionTools);
    resize.observe(stage);
    const diff=btn(tr("差分","Diff"),()=>preview(null));
    const more=action("…",tr("その他","More"),()=>{
      menu.classList.toggle("open");
      more.setAttribute("aria-expanded",menu.classList.contains("open"));
    });
    const menu=h("div",{class:"hc-menu"},zoomer,searchTab,diff,versions,undo,back);
    function closeMenu() { menu.classList.remove("open"); more.setAttribute("aria-expanded","false"); }
    menu.addEventListener("click",e=>{if (!zoomer.contains(e.target)) closeMenu();});
    const topbar=h("div",{class:"hc-top"},navButton,h("strong",{text:name,title:name}),badge,modes,menu,more,save);
    const stepBack=action("↶",tr("元に戻す","Undo edit"),()=>travel(-1));
    const stepForward=action("↷",tr("やり直し","Redo edit"),()=>travel(1));
    const kind=h("span",{class:"hc-kind"});
    const code=action("</>",tr("コード","Code"),()=>format("code"));
    const clear=btn(tr("解除","Clear formatting"),()=>markdown ? formatMarkdown(range,"clear") : change("unwrap"));
    styles.append(code,link,clear);
    const para=btn(tr("段落","Paragraph"),()=>insertMenu("p"));
    const table=btn(tr("表","Table"),insertMenu);
    const ul=btn(tr("リスト","List"),()=>insertMenu("ul"));
    const sheetButton=btn(markdown ? tr("原文","Source") : tr("要素","Element"),()=>openSheet(false));
    const formatBar=h("div",{class:"hc-format"},stepBack,stepForward,kind,styles,add,para,table,ul,sheetButton);
    const editingBar=h("div",{class:"hc-edit",hidden:true},topbar,formatBar);
    const workspace=h("div",{class:"hc-main"},nav,stage,tools,side,right);
    workspace.addEventListener("pointerdown",closeMenu);
    const pending=()=>dirty || changedCSS.size>0 || block.disabled || box.value!==original;
    // Keep user actions, never a snapshot of a script-modified DOM. Rebuild from
    // the same source revision on undo and replay the same commands in the sandbox.
    let init, cursor=0, replaying=false, lastInput=0;
    const journal=[];
    function record(msg,send=true) {
      const prev=journal[cursor-1], now=performance.now();
      const merge=cursor===journal.length && prev?.op===msg.op && now-lastInput<800 &&
        ((msg.op==="text" && msg.id===prev.id) || (msg.op==="css" && msg.index===prev.index));
      lastInput=now;
      if (merge) cursor--;
      journal.splice(cursor);
      journal.push(msg);
      cursor++;
      if (send) port.postMessage(msg);
      if (msg.op!=="css" && (msg.op!=="text" || /^h[1-3]$/.test(selected?.tag))) headings();
    }
    function repeat(msg) {
      const n=model.nodes.get(msg.id);
      switch(msg.op) {
        case "css":
          if (msg.css===sheets[msg.index]) changedCSS.delete(msg.index);
          else changedCSS.set(msg.index,msg.css);
          break;
        case "attrs":
          Object.assign(n.attrs,msg.attrs);
          n.fields=msg.fields;
          n.opening=msg.opening;
          break;
        case "replace":
          for (const [id,text] of msg.values) {
            const node=model.nodes.get(id);
            node.parts=[escapeText(text)];
            node.replacement=text;
          }
          break;
        case "insert": model.insert(n,msg.tag,msg.rows,msg.cols); break;
        case "format": model.format(n,msg.range,msg.tag,msg.href); break;
        default: model.change(n,msg.op,msg.html);
      }
    }
    async function travel(direction) {
      if (replaying || saving || block.disabled || !applySource()) return;
      const next=cursor+direction;
      if (next<0 || next>journal.length) return;
      if (markdown) {
        const msg=journal[direction>0 ? cursor : next];
        cursor=next;
        refreshMarkdown(msg,direction>0);
        return;
      }
      const id=selected?.id;
      replaying=true;
      lastInput=0;
      editingBar.inert=workspace.inert=true;
      const epoch=generation;
      try {
        // Don't throw away the current draft if the file changed on disk.
        const info=await api(endpoint+"/edit?"+new URLSearchParams({path}));
        if (epoch!==generation || !dialog.open) return;
        if (info.revision!==revision) throw Error(tr("ファイルが更新されました。再読み込みしてください","File changed. Reload before editing."));
        cursor=next;
        model=draft(info.tree);
        changedCSS.clear();
        for (const msg of journal.slice(0,cursor)) repeat(msg);
        dirty=model.patches().length>0;
        choose(null);
        if (tab==="css") block.onchange();
        if (!await replace(revision)) throw Error(tr("再読み込みに失敗しました","Could not reload"));
        port.postMessage({op:"replay",commands:journal.slice(0,cursor),id:model.nodes.has(id)?id:null});
        if (tab==="find") find();
        error.textContent="";
      } catch (err) { error.textContent=err.message; }
      finally {
        replaying=false;
        editingBar.inert=workspace.inert=false;
        controls();
      }
    }
    function controls() {
      save.disabled = saving || block.disabled || !pending();
      apply.disabled = saving || box.value === original;
      back.disabled = saving;
      stepBack.disabled=!cursor && box.value===original;
      stepForward.disabled=cursor>=journal.length || box.value!==original;
      diff.disabled=save.disabled;
      if (!model) return;
      if (markdown) {
        badge.textContent=pending()?tr("未保存","Unsaved"):tr("保存済み","Saved");
        badge.classList.toggle("dirty",pending());
        return;
      }
      const places=new Set(model.patches().map(([id])=>id));
      if (box.value!==original && selected) places.add(selected.id);
      const total=places.size+changedCSS.size;
      badge.textContent=total?tr("未保存 ("+total+"箇所)",total+" unsaved"):tr("保存済み","Saved");
      badge.classList.toggle("dirty",total>0);
    }
    box.addEventListener("input", controls);
    function applySource() {
      if (markdown) {
        if (selected && box.value!==original) applyMarkdown(model.change(selected,"edit",box.value));
        if (!tab) right.classList.remove("open");
        return true;
      }
      if (!apply.disabled && selected) {
        const template = document.createElement("template");
        template.innerHTML = box.value;
        for (const a of template.content.querySelectorAll("a,area")) {
          if (["href","xlink:href"].some(k=>a.hasAttribute(k) && !safeLink(a.getAttribute(k)))) {
            error.textContent = tr("リンク先を確認してください","Invalid URL in HTML");
            right.classList.add("open");
            return false;
          }
        }
        error.textContent = "";
        change("html",box.value);
      }
      if (!tab) right.classList.remove("open");
      return true;
    }
    function choose(node,canType) {
      selectionChanged(null);
      selected = node;
      if (error.dataset.selection) { error.textContent=""; delete error.dataset.selection; }
      tools.hidden = !node;
      panel.hidden = !!tab;
      codeArea.hidden=!node?.closing;
      attr.textContent=node?.tag || "—";
      kind.textContent=({p:tr("本文","Body"),h1:tr("見出し 1","Heading 1"),h2:tr("見出し 2","Heading 2"),
        h3:tr("見出し 3","Heading 3"),blockquote:tr("引用","Quote")}[node?.tag]||"")+(node?" <"+node.tag+">":tr("未選択","No selection"));
      clear.disabled=!/^(strong|em|code|a|b|i)$/.test(node?.tag);
      add.disabled=para.disabled=table.disabled=ul.disabled=!node;
      if (markdown) {
        frame?.querySelector(".hc-selected")?.classList.remove("hc-selected");
        node?.element.classList.add("hc-selected");
        kind.textContent=node ? (node.first===node.last ? tr(node.first+"行目","Line "+node.first) :
          tr(node.first+"〜"+node.last+"行目","Lines "+node.first+"–"+node.last)) : tr("未選択","No selection");
        hint.textContent=node ? kind.textContent : tr("編集するブロックを選択","Select a block to edit");
        codeArea.hidden=!node;
        box.value=node?.raw || "";
        original=box.value;
        up.disabled=!node || !model.neighbor(node,-1);
        down.disabled=!node || !model.neighbor(node,1);
        headings();
        controls();
        positionTools();
        return;
      }
      attributes();
      headings();
      attr.disabled=!(node?.id>=0 && node.attrs);
      crumbs.replaceChildren();
      if (node) for (const ancestor of model.ancestors(node)) {
        if (!present.has(ancestor.id)) continue;
        if (crumbs.childElementCount) crumbs.append(" › ");
        const chip=btn(ancestor.tag,()=>{
          if (applySource()) { right.classList.add("open"); port.postMessage({op:"select",id:ancestor.id,quiet:true}); }
        });
        if (ancestor===node) chip.setAttribute("aria-current","true");
        crumbs.append(chip);
      }
      crumbs.hidden=!crumbs.childElementCount;
      crumbs.scrollLeft=crumbs.scrollWidth;
      opening.textContent = node?.opening || "";
      closing.textContent = node?.closing || "";
      box.value = node ? model.render(node.parts) : "";
      original = box.value;
      controls();
      if (!node) { hint.textContent=tr("文書の要素を選択","Select an element"); return; }
      hint.textContent=tr("選択パス","Selection path");
      positionTools();
      up.disabled = !model.neighbor(node,-1);
      down.disabled = !model.neighbor(node,1);
      markup.disabled = !node.closing;
    }
    function change(op,html) {
      if (!selected || saving) return;
      if (op !== "html" && box.value !== original && !applySource()) return;
      if (markdown) return applyMarkdown(model.change(selected,op));
      const msg = model.change(selected,op,html);
      dirty = true;
      record(msg);
      if (op === "html") { original = box.value; leaves.delete(selected.id); }
      if (op === "remove" || op==="unwrap") choose(null);
      controls();
    }
    function connect(channel) {
      port = channel;
      port.onmessage = ({data}) => {
        if (!model || saving || !data || channel !== port) return;
        if (data.ready) {
          present=new Set(data.present);
          leaves=new Set(data.leaves);
          headings();
          ready = true;
          acknowledge?.(true);
          return;
        }
        if (data.rect) {
          if (Object.values(data.rect).every(Number.isFinite)) { rect=data.rect; positionTools(); }
          return;
        }
        if (previewing) return;
        const node = model.nodes.get(data.id);
        if (Object.hasOwn(data,"range")) {
          if (tab) return;
          if (node && node!==selected && box.value===original) choose(node);
          selectionChanged(node && node===selected ? data.range : null, data.linked);
          return;
        }
        if (typeof data.text === "string") {
          selectionChanged(null);
          if (node !== selected || !node?.closing || node.parts.length !== 1 ||
              typeof node.parts[0] !== "string" || node.parts[0].includes("<")) return;
          const value = data.text.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
          record(model.change(node,"text",value),false);
          box.value = value;
          original = box.value;
          dirty = true;
          controls();
          return;
        }
        if (box.value !== original && !applySource()) return;
        choose(model.nodes.get(data.id),data.canType);
        if (!node) {
          error.dataset.selection="true";
          error.textContent=tr("自動生成された要素などは編集できません","This element cannot be edited");
        }
      };
      if (init) { port.postMessage({...init,ratio}); return; }
      const decoder=document.createElement("textarea");
      const literals=model.typing.map(id=>{
        decoder.innerHTML=model.nodes.get(id).parts[0];
        return decoder.value;
      });
      init={init:model.typing,literals};
      port.postMessage({...init,ratio});
    }
    async function startEdit() {
      edit.disabled = true;
      generation++;
      clearTimeout(timer);
      try {
        const info = await api(endpoint+"/edit?"+new URLSearchParams({path}));
        if (!dialog.open) return;
        model = markdown ? ConsoleMarkdownDraft(info.markdown,tr) : draft(info.tree);
        dialog.classList.add("hc-studio");
        elements.setAttribute("aria-pressed","true");
        viewMode(false);
        magnify(100);
        sheets=info.styles || [];
        cssTab.disabled=!sheets.length;
        block.replaceChildren(...sheets.map((_,i)=>h("option",{value:String(i),text:"<style> "+(i+1)})));
        revision = info.revision;
        error.textContent = "";
        history = info.history || [];
        versions.disabled = !history.length;
        undo.disabled = !info.canUndo;
        hint.textContent = tr("編集する要素をタップ","Select an element");
        choose(null);
        show(false);
        side.hidden = bar.hidden = true;
        editingBar.hidden = false;
        if (!await replace(revision) && model) {
          leave(true);
          error.textContent = tr("編集画面を開けませんでした。もう一度お試しください","Could not load editor. Try again.");
        }
      } catch (err) { leave(true); error.textContent = err.message; }
    }
    function discard() {
      return !saving && (!pending() || confirm(tr("未保存の変更を破棄しますか？","Discard unsaved changes?")));
    }
    function leave(force) {
      if (!force && !discard()) return;
      acknowledge?.(false);
      port?.close();
      port = model = init = rect = null;
      journal.length=cursor=0;
      previewing=false;
      dialog.classList.remove("hc-studio","hc-preview","hc-no-nav");
      nav.classList.remove("open");
      right.classList.remove("open");
      filter.value="";
      closeMenu();
      dirty = ready = false;
      tab="";
      extra.hidden=true;
      cssTab.setAttribute("aria-pressed","false");
      searchTab.setAttribute("aria-pressed","false");
      changedCSS.clear();
      block.disabled=false;
      invalidCSS.textContent=source.value=query.value=replacement.value="";
      choose(null);
      panel.classList.remove("shown");
      editingBar.hidden = true;
      bar.hidden = side.hidden = false;
      revision = "";
      error.textContent = "";
      generation++;
      if (dialog.open) poll();
    }
    const bar = h("div", { class: "hc-bar" }, h("strong", { text: name }), text, pick, toggle, edit,
        h("a", { class: "btn", text: tr("スレッド", "Thread"), href: "/#focus/" + thread, target: "_blank", rel: "noopener" }),
        btn(tr("閉じる", "Close"), () => { if (discard()) dialog.close(); }));
    const dialog = h("dialog", { class: "hc-dialog", "aria-label": name },
      bar, editingBar, pop,
      error, workspace);

    if (markdown) {
      dialog.classList.add("hc-markdown-dialog");
      cssTab.hidden=pretty.hidden=attr.hidden=opening.hidden=closing.hidden=true;
      tools.prepend(markup);
      box.addEventListener("select", markdownRange);
      box.addEventListener("input", markdownRange);
      box.addEventListener("keyup", markdownRange);
      box.addEventListener("pointerup", markdownRange);
    }
    function show(visible) {
      side.classList.toggle("shown", visible);
      toggle.setAttribute("aria-expanded", String(visible));
    }
    function setMode(next) {
      mode = next;
      text.setAttribute("aria-pressed", String(mode === "text"));
      pick.setAttribute("aria-pressed", String(mode === "pick"));
      if (ready) send({ action: "mode", mode });
    }
    function cancel() {
      if (compose.querySelector("textarea:disabled")) return;
      compose.hidden = true;
      compose.replaceChildren();
    }

    function editor(container, id, anchor) {
      const label = id ? tr("返信", "Reply") : tr("コメント", "Comment");
      // Generic recovery cannot restore the selected anchor or reopen this dialog.
      const box = h("textarea", { "data-ephemeral": "", name: "hc:" + path + ":" + (id || ""), rows: id ? 2 : 4, placeholder: label, "aria-label": label });
      const submit = btn(tr("送信", "Send"), submitBody);
      const actions = h("div", { class: "hc-actions" }, id ? null : btn(tr("キャンセル", "Cancel"), cancel), submit);
      container.append(box, actions);
      box.addEventListener("keydown", e => {
        if (!e.isComposing && e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          submitBody();
        }
      });
      async function submitBody() {
        const body = box.value.trim();
        if (!body || box.disabled) return;
        if (!within(body, 10000)) {
          error.textContent = tr("10,000文字以内で入力してください", "Limit your message to 10,000 characters");
          return;
        }
        box.disabled = submit.disabled = true;
        const posted = await post(id ? "/" + id + "/replies" : "", id ? { body } : { path, anchor, body });
        box.disabled = submit.disabled = false;
        if (posted) {
          box.value = "";
          if (!id) {
            cancel();
            cards.get(posted.id)?.node.scrollIntoView({ block: "nearest" });
          }
        }
      }
      return box;
    }

    async function post(suffix, body) {
      try {
        const { comment, delivery } = await api(endpoint + suffix, { method: "POST", body });
        if (!dialog.open) return;
        writes++;
        update(comment);
        cards.get(comment.id).warning.textContent = delivery === "failed"
          ? tr("保存済み・AIへの送信に失敗しました", "Saved, but not delivered to AI") : "";
        highlight();
        error.textContent = "";
        return comment;
      } catch (err) { error.textContent = err.message; }
    }

    function update(comment) {
      const { id, anchor, replies, status } = comment;
      if (!cards.has(id)) {
        const chip = h("span", { class: "hc-chip", role: "status" });
        const history = h("div", { class: "hc-messages" });
        const warning = h("div", { class: "hc-error", role: "alert" });
        const resolve = btn(tr("解決", "Resolve"), async () => {
          resolve.disabled = true;
          await post("/" + id + "/resolve", {});
          resolve.disabled = false;
        });
        const node = h("article", {}, h("div", { class: "hc-actions" }, chip, resolve), quote(anchor), history, warning);
        editor(node, id);
        node.addEventListener("click", e => {
          if (e.target.closest("button, textarea")) return;
          send({ action: "scroll", id });
          show(false);
        });
        lost.before(node);
        cards.set(id, { node, chip, history, warning, resolve });
      }
      const card = cards.get(id);
      const activity = status === "needs_agent" ? comment.activity : null;
      const same = card.comment?.status === status && card.comment.replies.length === replies.length;
      if (same && card.comment.activity === comment.activity) return false;
      card.comment = comment;
      card.resolve.hidden = status === "resolved";
      card.chip.dataset.status = status;
      card.node.dataset.activity = activity || "";
      card.chip.replaceChildren(chipText(status, activity));
      if (activity === "thinking") {
        card.chip.append(h("span", { class: "hc-working", "aria-hidden": "true" }));
      }
      if (same) return false; // Only the indicator changed. Preserve drafts and selections.
      card.history.replaceChildren(...replies.map(r => {
        const agent = r.role === "agent";
        return h("div", { class: agent ? "hc-agent" : "hc-person" },
          h("b", { text: agent ? "AI" : tr("あなた", "You") }), h("p", { text: r.body }));
      }));
      return true;
    }

    function chipText(status, activity) {
      if (activity === "thinking") return tr("AIが考え中", "AI is thinking");
      if (activity === "next") return tr("次にAIが考えます", "Next in line");
      if (activity === "queued") return tr("順番待ち", "Queued");
      return { needs_agent: tr("AIの返信待ち", "Awaiting AI reply"), needs_person: tr("あなたの番", "Your turn"),
        resolved: tr("解決済み", "Resolved") }[status];
    }

    function highlight() {
      if (ready) send({ action: "anchors", comments: Array.from(cards.values(), ({ comment }) => {
        const { id, anchor, status } = comment;
        return { id, anchor, status };
      }) });
    }

    function receive({ source, data, ports }) {
      if (!dialog.open || !source || !data) return;
      if (source !== inner()) return;
      if (model && !(restore && data.type === "scroll")) {
        if (!port && data.type === "editor" && ports[0]) connect(ports[0]);
        return;
      }
      switch (data.type) {
        case "ready":
          if (ready) return;
          ready = true;
          acknowledge?.(true);
          send({ action: "scroll", ratio });
          setMode(mode);
          highlight();
          break;
        case "scroll":
          if (Number.isFinite(data.ratio) && data.ratio >= 0 && data.ratio <= 1) restore?.(data.ratio);
          break;
        case "cancel": setMode("text"); break;
        case "pick":
        case "select": {
          const anchor = selection(data.type, data.anchor);
          if (!anchor) return;
          if (data.type === "pick") setMode("text");
          if (!compose.hidden || document.activeElement instanceof HTMLTextAreaElement) return;
          compose.hidden = false;
          compose.append(quote(anchor));
          show(true);
          side.scrollTop = 0;
          editor(compose, null, anchor).focus();
          break;
        }
        case "placed": {
          if (!Array.isArray(data.missing) || data.missing.length > cards.size) return;
          for (const id of data.missing) {
            if (typeof id !== "string" || !cards.has(id)) return;
          }
          const missing = new Set(data.missing);
          const focused = document.activeElement;
          let count = 0;
          for (const [id, card] of cards) {
            const absent = missing.has(id);
            if (absent) count++;
            if (absent !== Boolean(card.missing)) {
              if (absent) list.append(card.node);
              else lost.before(card.node);
              card.missing = absent;
              if (card.node.contains(focused)) focused.focus({ preventScroll: true });
            }
          }
          lost.hidden = !count;
          break;
        }
        case "focus": {
          const card = cards.get(data.id);
          if (!card || !compose.hidden || document.activeElement instanceof HTMLTextAreaElement) return;
          show(true);
          for (const c of cards.values()) c.node.classList.toggle("selected", c === card);
          card.node.scrollIntoView({ block: "nearest" });
          break;
        }
      }
    }

    function markdownRange() {
      if (!selected) return;
      const {selectionStart:start,selectionEnd:end}=box;
      selectionChanged(start<end ? {start,end} : null);
    }
    function formatMarkdown(chosen,tag,href) {
      if (!chosen || !selected) return;
      const {start,end}=chosen, text=box.value.slice(start,end);
      if (!text) return;
      let value;
      if (tag==="clear") {
        value=text.replace(/^(\*\*|__|\*|_|`+)([\s\S]+)\1$/, "$2").replace(/^\[([^\]]+)\]\(.*\)$/,"$1");
        if (value===text) {
          hint.textContent=tr("記号を含めて原文を選択してください","Select the source including formatting marks");
          return;
        }
      } else if (tag==="a") {
        value="["+text.replaceAll("]","\\]")+"]("+href.replaceAll(" ","%20").replaceAll("(","%28").replaceAll(")","%29")+")";
      } else {
        const fence=tag==="code" ? "`".repeat(1+(text.match(/`+/g)||[]).reduce((n,s)=>Math.max(n,s.length),0)) :
          tag==="strong" ? "**" : "*";
        const pad=tag==="code" && /^`|`$/.test(text) ? " " : "";
        value=fence+pad+text+pad+fence;
      }
      box.setRangeText(value,start,end,"select");
      applyMarkdown(model.change(selected,"edit",box.value));
    }
    function applyMarkdown(msg) {
      if (!msg) return;
      record(msg,false);
      refreshMarkdown(msg,true);
    }
    function refreshMarkdown(msg,forward) {
      model.replay(msg,forward);
      model.mount(frame.firstElementChild,renderMarkdown);
      dirty=model.dirty;
      const id=forward ? msg.id : msg.previous;
      choose(model.nodes.get(id) || model.nodes.get(model.nodes.size-1));
      if (!tab) selected.element.scrollIntoView({block:"nearest"});
      positionTools();
    }
    function selectMarkdown(node,center=false) {
      if (!node || previewing) return;
      if (tab) display("");
      if (box.value!==original && selected!==node) {
        // Applying a draft may split a block and shift the clicked block's index.
        const offset=node.start, delta=model.source.length, later=node.start>selected.start;
        applySource();
        const start=offset+(later ? model.source.length-delta : 0);
        node=[...model.nodes.values()].find(n=>n.start<=start && n.end>=start);
        if (!node) return;
      }
      if (node!==selected) choose(node);
      if (center) node.element.scrollIntoView({block:"center"});
      positionTools();
    }
    function mountMarkdown(view,body) {
      model.mount(body,renderMarkdown);
      headings();
      if (!model.source.trim()) choose(model.nodes.get(0));
      view.addEventListener("scroll",positionTools);
      view.addEventListener("keydown",e=>{
        if (!model || previewing || (e.key!=="Enter" && e.key!==" ")) return;
        const el=e.target.closest("[data-block]");
        if (!el) return;
        e.preventDefault();
        selectMarkdown(model.nodes.get(Number(el.dataset.block)));
        openSheet(true);
      });
      view.addEventListener("click",e=>{
        const el=e.target.closest("[data-block]");
        if (!el || !model || previewing) return;
        selectMarkdown(model.nodes.get(Number(el.dataset.block)));
      });
      const selectText=()=>{
        const sel=window.getSelection();
        if (!model || previewing || !sel?.rangeCount || sel.isCollapsed || box.value!==original) return;
        const first=sel.getRangeAt(0).startContainer;
        const el=(first.nodeType===Node.ELEMENT_NODE ? first : first.parentElement)?.closest("[data-block]");
        if (!el || !body.contains(el) || !el.contains(sel.focusNode) || !el.contains(sel.anchorNode)) return;
        const node=model.nodes.get(Number(el.dataset.block));
        selectMarkdown(node);
        const text=sel.toString(), start=box.value.indexOf(text);
        // Rendered characters need not map one-to-one to source (links, escapes, entities).
        if (start<0 || start!==box.value.lastIndexOf(text)) {
          selectionChanged(null);
          hint.textContent=tr("原文で文字を選択してください","Select text in the source");
          return;
        }
        box.setSelectionRange(start,start+text.length);
        markdownRange();
      };
      view.addEventListener("mouseup",selectText);
      view.addEventListener("touchend",selectText);
    }

    function renderMarkdown(container, source, mapBlocks) {
      const fragment = ConsolePreview.markdown(source, mapBlocks);
      for (const a of fragment.querySelectorAll("a[href]")) {
        a.title=a.getAttribute("href");
        a.removeAttribute("href");
      }
      container.replaceChildren(fragment);
      for (const img of container.querySelectorAll("img[data-pv-src]")) {
        ConsolePreview.loadImage(img,{url:path,attachments},()=>dialog.open && container.contains(img));
      }
    }

    // One frame loaded by URL: iOS Safari left a srcdoc frame nested in a sandboxed frame blank.
    async function replace(next, source) {
      const epoch = generation;
      if (ready) {
        ratio = await new Promise(resolve => {
          const fallback = setTimeout(() => resolve(ratio), 400);
          restore = value => { clearTimeout(fallback); resolve(value); };
          send({ action: "getScroll" });
        });
        restore = null;
      }
      if (!dialog.open || epoch !== generation) return false;
      ready = false;
      if (markdown) {
        await ConsolePreview.ensureMarkdown();
        if (!dialog.open || generation !== epoch) return false;
        overlay?.close();
        const body = h("div", {class:"hc-paper"});
        const view = h("div", {class:"hc-markdown",tabindex:0},body);
        frame = view;
        stage.replaceChildren(view);
        if (model) {
          overlay=null;
          mountMarkdown(view,body);
          view.scrollTop=ratio*Math.max(0,view.scrollHeight-view.clientHeight);
          return true;
        }
        renderMarkdown(body, source);
        overlay = ConsoleDocumentOverlay(view, data => receive({source:view,data}));
        overlay.ready();
        return true;
      }
      const src = "/console/api" + endpoint + "/view?" + new URLSearchParams({ path, rev: next, ...(model ? {edit:1} : {}) });
      // The overlay reports ready on the document's load; an error page never does.
      for (let attempt = 0; attempt < 2; attempt++) {
        const loader = h("iframe", { title: name, sandbox: "allow-scripts", src });
        port?.close();
        port = null;
        frame = loader;
        const accepted = await new Promise(resolve => {
          let timeout = setTimeout(() => finish(false), 15000);
          function finish(ok) {
            clearTimeout(timeout);
            acknowledge = null;
            resolve(ok);
          }
          acknowledge = finish;
          loader.addEventListener("load", () => {
            if (!dialog.open || loader !== frame || !acknowledge) return;
            clearTimeout(timeout);
            timeout = setTimeout(() => finish(false), 1500);
          }, { once: true });
          stage.replaceChildren(loader);
        });
        if (!dialog.open || epoch !== generation) return false;
        if (accepted) return true;
      }
      frame = null;
      stage.replaceChildren(h("div", { class: "hc-error", role: "alert",
        text: tr("HTMLを読み込めませんでした", "Could not load HTML") }),
        btn(tr("再試行", "Retry"), () => {
          stage.replaceChildren();
          revision = "";
          poll();
        }));
      return false;
    }

    async function poll() {
      const version = writes, epoch = generation;
      try {
        const data = await api(endpoint + "?" + new URLSearchParams({ path, since: revision }));
        if (!dialog.open || generation !== epoch) return;
        let changed = false;
        if (version === writes) for (const comment of data.comments) changed = update(comment) || changed;
        if (typeof (markdown ? data.markdown : data.html) === "string") {
          edit.disabled = true;
          if (!await replace(data.revision, data.markdown)) return;
          edit.disabled = false;
          revision = data.revision;
        } else if (changed) highlight();
      } catch (err) { error.textContent = err.message; }
      if (dialog.open && generation === epoch) timer = setTimeout(poll, 2500);
    }

    dialog.addEventListener("keydown", e => e.stopPropagation());
    dialog.addEventListener("cancel", e => {
      if (model) {
        e.preventDefault();
        if (replaying) return;
        if (menu.classList.contains("open")) closeMenu();
        else if (narrow.matches && nav.classList.contains("open")) nav.classList.remove("open");
        else if (right.classList.contains("open")) closeSheet();
        else if (previewing) viewMode(false);
        else leave(false);
        return;
      }
      if (!compose.hidden || mode === "pick") {
        e.preventDefault();
        if (mode === "pick") setMode("text");
        else cancel();
      }
    });
    const unregister = window.ConsoleNet.busy(() =>
      pending() || Array.from(dialog.querySelectorAll("textarea:not(.hc-source textarea,.hc-extra textarea)")).some(box => box.value.length > 0));
    dialog.addEventListener("close", () => {
      port?.close();
      overlay?.close();
      resize.disconnect();
      unregister();
      acknowledge?.(false);
      clearTimeout(timer);
      window.removeEventListener("message", receive);
      dialog.remove();
    });
    document.body.append(dialog);
    dialog.showModal();
    show(false);
    setMode("text");
    window.addEventListener("message", receive);
    poll();
  }

  return { enabled, button, attachment, open };
})();
