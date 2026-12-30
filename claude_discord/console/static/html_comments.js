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
      return !/[/\\\x00-\x1f]/.test(name) && /\.html?$/i.test(name) ? "t" + match[1] : null;
    } catch { return null; }
  }

  function button(path, name) {
    if (!enabled() || !owner(path)) return null;
    const action = btn("💬 " + tr("コメント", "Comments"), () => open(path, name));
    action.title = name;
    return action;
  }

  // Deep links can render before the preview settings arrive.
  function attachment(path, name) {
    if (!owner(path)) return null;
    if (enabled()) return button(path, name);
    const slot = h("span", { hidden: true });
    (settings ||= window.ConsoleDevPreview.load().catch(() => {})).then(() => {
      slot.replaceWith(button(path, name) || "");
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

  const quote = a => h("blockquote", { text: a.kind === "text"
    ? [...a.exact].slice(0, 200).join("") : "<" + a.tag + "> " + a.text });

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
        return {id:item.id, items:[item]};
      });
    }
    const root = prepare(tree);
    const render = parts => parts.map(p => typeof p === "string" ? p :
      p.items.map(n => n.opening + render(n.parts) + n.closing).join("")).join("");
    function index(parts) {
      const siblings = [];
      for (const slot of parts) if (typeof slot !== "string") {
        for (const node of slot.items) {
          nodes.set(node.id,node);
          places.set(node,{slot,siblings});
          siblings.push(node);
          index(node.parts);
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
      if (op === "html" || op === "text") {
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
      return {id:serial--, opening:"<"+tag+attr+">", parts, closing:"</"+tag+">"};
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
      return {op:"insert",id:node.id,html:added.opening+render(added.parts)+added.closing,ids};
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
          else visit(p.items[0].parts);
        }
      }
      visit(root);
      return result;
    }
    return {nodes,typing,neighbor,render,change,insert,format,patches};
  }

  function open(path, name) {
    const thread = owner(path);
    if (!enabled() || !thread) return;
    const cards = new Map();
    let frame, acknowledge, ready = false, mode = "text", ratio = 0, restore, timer, revision = "", writes = 0;
    const inner = () => frame?.contentWindow;
    const send = data => inner()?.postMessage(data, "*");
    const stage = h("div", { class: "hc-stage" });
    const lost = h("h3", { text: tr("場所が分からなくなったコメント", "Lost their place"), hidden: true });
    const list = h("div", { class: "hc-list" }, lost);
    const compose = h("div", { class: "hc-compose", hidden: true });
    const side = h("div", { class: "hc-side" }, compose, list);
    const error = h("div", { class: "hc-error", role: "alert" });
    let busy = false;
    const working = h("div", { class: "hc-working", role: "status", hidden: true },
      h("span", { class: "hc-working-bar", "aria-hidden": "true" }), h("span", { text: tr("AIが作業中…", "AI is working…") }));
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
      link.disabled = insideLink;
      styles.hidden = !value;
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
        if (target!==selected || box.value!==original) return;
        const msg=model.format(target,chosen,tag,href);
        if (!msg) {
          hint.textContent=tr("同じ要素内の文字を選び直してください","Reselect text within one element");
          return;
        }
        dirty=true;
        choose(target);
        port.postMessage(msg);
      }
      if (tag!=="a") return apply();
      popup(tr("リンク先","Link URL"),url,warning,btn(tr("リンクを追加","Add link"),apply));
      url.focus();
    }
    function insertMenu() {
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
        if (!applyHTML()) return;
        const msg=model.insert(selected,tag,rows.valueAsNumber,cols.valueAsNumber);
        dirty=true;
        port.postMessage(msg);
        controls();
      }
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
      if (!action && !applyHTML()) return;
      const body={path,revision,...(action || {patches:model.patches()})};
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
      editingBar.inert = stage.inert = panel.inert = true;
      try {
        await api(endpoint+"/edit",{method:"POST",body});
        leave(true);
      } catch (err) {
        error.textContent = err.message;
      } finally {
        saving = editingBar.inert = stage.inert = panel.inert = false;
        controls();
      }
    }
    const save = btn(tr("保存","Save"), () => preview(null));
    const undo = btn(tr("元に戻す","Undo"), () => preview({undo:true}));
    const back = btn(tr("コメントに戻る","Back to comments"), () => leave(false));
    const up = btn("↑", () => change("up"));
    const down = btn("↓", () => change("down"));
    up.setAttribute("aria-label","↑");
    down.setAttribute("aria-label","↓");
    up.title = tr("上へ","Move up");
    down.title = tr("下へ","Move down");
    const markup = btn("HTML", () => { panel.classList.add("shown"); box.focus(); });
    const tools = h("div",{class:"hc-tools",hidden:true},up,down,
      btn(tr("複製","Duplicate"),()=>change("duplicate")),markup,add,
      btn(tr("削除","Delete"),()=>change("remove")));
    const hint = h("span",{role:"status"});
    const opening = h("code"), closing = h("code");
    const box = h("textarea",{"data-ephemeral":"",spellcheck:"false",rows:12,
      "aria-label":tr("タグの内側のHTMLを編集","Edit HTML between the tags")});
    const apply = btn(tr("適用","Apply"),applyHTML);
    const panel = h("div",{class:"hc-side hc-source",hidden:true},
      h("strong",{text:box.getAttribute("aria-label")}),opening,box,closing,
      h("div",{class:"hc-actions"},btn(tr("キャンセル","Cancel"),()=>{
        box.value = original;
        error.textContent = "";
        panel.classList.remove("shown");
        controls();
      }),apply));
    const editingBar = h("div",{class:"hc-bar hc-edit",hidden:true},back,undo,versions,save,tools,styles,hint);
    const pending = () => dirty || box.value !== original;
    function controls() {
      save.disabled = saving || !pending();
      apply.disabled = saving || box.value === original;
      back.disabled = saving;
    }
    box.addEventListener("input", controls);
    function applyHTML() {
      if (!apply.disabled && selected) {
        const template = document.createElement("template");
        template.innerHTML = box.value;
        for (const a of template.content.querySelectorAll("a,area")) {
          if (["href","xlink:href"].some(k=>a.hasAttribute(k) && !safeLink(a.getAttribute(k)))) {
            error.textContent = tr("リンク先を確認してください","Invalid URL in HTML");
            panel.classList.add("shown");
            return false;
          }
        }
        error.textContent = "";
        change("html",box.value);
      }
      panel.classList.remove("shown");
      return true;
    }
    function choose(node,canType) {
      selectionChanged(null);
      selected = node;
      tools.hidden = !node;
      panel.hidden = !node?.closing;
      opening.textContent = node?.opening || "";
      closing.textContent = node?.closing || "";
      box.value = node ? model.render(node.parts) : "";
      original = box.value;
      controls();
      if (!node) return;
      hint.textContent = canType ? tr("文字を選択して書式を変更","Select text to format") : "";
      up.disabled = !model.neighbor(node,-1);
      down.disabled = !model.neighbor(node,1);
      markup.disabled = !node.closing;
    }
    function change(op,html) {
      if (!selected || saving) return;
      if (op !== "html" && box.value !== original && !applyHTML()) return;
      const msg = model.change(selected,op,html);
      dirty = true;
      port.postMessage(msg);
      if (op === "html") original = box.value;
      if (op === "remove") { choose(null); hint.textContent = ""; }
      controls();
    }
    function connect(channel) {
      port = channel;
      port.onmessage = ({data}) => {
        if (!model || saving || !data || channel !== port) return;
        if (data.ready) {
          ready = true;
          acknowledge?.(true);
          return;
        }
        const node = model.nodes.get(data.id);
        if (Object.hasOwn(data,"range")) {
          if (node && node!==selected && box.value===original) choose(node);
          selectionChanged(node && node===selected ? data.range : null, data.linked);
          return;
        }
        if (typeof data.text === "string") {
          selectionChanged(null);
          if (node !== selected || !node?.closing || node.parts.length !== 1 ||
              typeof node.parts[0] !== "string" || node.parts[0].includes("<")) return;
          const value = data.text.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
          model.change(node,"text",value);
          box.value = value;
          original = box.value;
          dirty = true;
          controls();
          return;
        }
        if (box.value !== original && !applyHTML()) return;
        choose(model.nodes.get(data.id),data.canType);
        if (!node) hint.textContent = tr("自動生成された要素などは編集できません","This element cannot be edited");
      };
      port.postMessage({init:model.typing,ratio});
    }
    async function startEdit() {
      edit.disabled = true;
      generation++;
      clearTimeout(timer);
      try {
        const info = await api(endpoint+"/edit?"+new URLSearchParams({path}));
        if (!dialog.open) return;
        model = draft(info.tree);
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
      port = model = null;
      dirty = ready = false;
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
      working, error, h("div", { class: "hc-main" }, stage, side, panel));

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
        const ok = await post(id ? "/" + id + "/replies" : "", id ? { body } : { path, anchor, body });
        box.disabled = submit.disabled = false;
        if (ok) {
          box.value = "";
          if (!id) cancel();
          setBusy(true); // until the next poll says whether the turn has started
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
        return true;
      } catch (err) { error.textContent = err.message; }
    }

    function update(comment) {
      const { id, anchor, replies, status } = comment;
      if (!cards.has(id)) {
        const chip = h("span", { class: "hc-chip" });
        const history = h("div");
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
      if (card.comment?.status === status && card.comment.replies.length === replies.length) return false;
      card.comment = comment;
      card.resolve.hidden = status === "resolved";
      card.chip.dataset.status = status;
      card.chip.textContent = chipText(status);
      card.history.replaceChildren(...replies.map(r => h("p", {},
        h("b", { text: r.role === "agent" ? "AI" : tr("あなた", "You") }), " " + r.body)));
      return true;
    }

    function chipText(status) {
      if (status === "needs_agent" && busy) return tr("AIが作業中", "AI is working");
      return { needs_agent: tr("AIの番", "AI's turn"), needs_person: tr("あなたの番", "Your turn"),
        resolved: tr("解決済み", "Resolved") }[status];
    }
    function setBusy(next) {
      if (busy === next) return;
      busy = next;
      working.hidden = !busy;
      for (const card of cards.values()) if (card.comment) card.chip.textContent = chipText(card.comment.status);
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

    // One frame loaded by URL: iOS Safari left a srcdoc frame nested in a sandboxed frame blank.
    async function replace(next) {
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
        setBusy(data.working === true);
        let changed = false;
        if (version === writes) for (const comment of data.comments) changed = update(comment) || changed;
        if (typeof data.html === "string") {
          edit.disabled = true;
          if (!await replace(data.revision)) return;
          edit.disabled = false;
          revision = data.revision;
        } else if (changed) highlight();
      } catch (err) { error.textContent = err.message; }
      if (dialog.open && generation === epoch) timer = setTimeout(poll, 2500);
    }

    dialog.addEventListener("keydown", e => e.stopPropagation());
    dialog.addEventListener("cancel", e => {
      if (model) { e.preventDefault(); leave(false); return; }
      if (!compose.hidden || mode === "pick") {
        e.preventDefault();
        if (mode === "pick") setMode("text");
        else cancel();
      }
    });
    const unregister = window.ConsoleNet.busy(() =>
      pending() || Array.from(dialog.querySelectorAll("textarea:not(.hc-source textarea)")).some(box => box.value.length > 0));
    dialog.addEventListener("close", () => {
      port?.close();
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
