// Establish the channel before any document script. Only the parent owns source and writes.
(() => {
  "use strict";
  const {port1, port2} = new MessageChannel();
  parent.postMessage({type:"editor"}, "*", [port2]);
  const send = port1.postMessage.bind(port1);
  const nodes = new Map(), keys = new WeakMap();
  let active, outline, allowed, preview=false, replay=false;
  function bind(node, id) {
    nodes.set(id, node);
    keys.set(node, id);
    node.removeAttribute("data-hc-id");
  }
  function position() {
    if (!active) return;
    const r = active.getBoundingClientRect();
    if (!replay) send({rect:{top:r.top,bottom:r.bottom,right:r.right}});
    Object.assign(outline.style, {left:r.left+"px", top:r.top+"px", width:r.width+"px", height:r.height+"px"});
  }
  function select(node,quiet=false) {
    if (active && active.hasAttribute("data-hc-typing")) {
      active.removeAttribute("contenteditable");
      active.removeAttribute("data-hc-typing");
    }
    active = node;
    outline.hidden = !node;
    if (!node || replay) return;
    position();
    const id = keys.get(node);
    const canType = allowed.has(id) && !node.children.length && node instanceof HTMLElement;
    if (canType) {
      node.setAttribute("contenteditable","plaintext-only");
      node.setAttribute("data-hc-typing","");
      if (!quiet) node.focus({preventScroll:true});
    }
    send({id, canType});
  }
  document.addEventListener("selectionchange", () => {
    if (!allowed || preview || replay) return;
    const selection = getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return;
    const r = selection.getRangeAt(0);
    const run = r.startContainer;
    const node = run.parentElement;
    if (run !== r.endContainer || run.nodeType !== 3 || !keys.has(node)) {
      send({range:null});
      return;
    }
    let child = 0;
    for (let prev = run.previousSibling; prev; prev=prev.previousSibling)
      if (prev.nodeType===1) child++;
    send({id:keys.get(node),range:{text:run.data,start:r.startOffset,end:r.endOffset,child},
      linked:!!node.closest("a")});
  });
  addEventListener("click", event => {
    if (preview) { if (event.target.closest("a,button,input")) event.preventDefault(); return; }
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!allowed || !event.isTrusted) return;
    const node = event.target;
    if (node === active) return;
    if (keys.has(node)) select(node);
    else { select(null); send({id:null}); }
  }, true);
  addEventListener("input", event => {
    if (event.isTrusted && active && event.target === active && active.hasAttribute("data-hc-typing"))
      { send({id:keys.get(active), text:active.textContent}); position(); }
  }, true);
  addEventListener("beforeinput", e => {
    if (e.inputType === "insertParagraph" || e.inputType === "insertLineBreak") e.preventDefault();
  }, true);
  addEventListener("load", () => {
    const sheets = new Map();
    for (const sheet of document.querySelectorAll("style[data-hc-style]")) {
      const i = Number(sheet.dataset.hcStyle);
      sheets.set(i, sheets.has(i) ? null : sheet);
      sheet.removeAttribute("data-hc-style");
    }
    const ambiguous = new Set();
    for (const node of document.querySelectorAll("[data-hc-id]")) {
      const id = Number(node.dataset.hcId);
      if (!nodes.has(id)) bind(node, id);
      else {
        node.removeAttribute("data-hc-id");
        ambiguous.add(id);
      }
    }
    // Scripts may have cloned a marked node before load. Neither copy is reliable.
    for (const id of ambiguous) {
      keys.delete(nodes.get(id));
      nodes.delete(id);
    }
    outline = document.createElement("div");
    outline.style.cssText = "position:fixed;pointer-events:none;outline:2px solid #188679;outline-offset:3px;border-radius:5px;z-index:2147483647";
    outline.hidden = true;
    document.body.append(outline);
    addEventListener("scroll", position, true);
    addEventListener("resize", position);
    port1.onmessage = ({data}) => handle(data);
    function handle(data) {
      if (data.op==="preview") {
        preview=data.on;
        getSelection()?.removeAllRanges();
        select(preview ? null : nodes.get(data.id),true);
        return;
      }
      if (data.op==="replay") {
        replay=true;
        try { for (const command of data.commands) handle(command); }
        finally {
          replay=false;
          select(null);
          const target=nodes.get(data.id);
          if (target?.isConnected) select(target,true);
        }
        return;
      }
      if (data.init) {
        allowed = new Set(data.init);
        scrollTo(0, data.ratio * Math.max(0, document.documentElement.scrollHeight-innerHeight));
        send({ready:true, present:[...nodes.keys()], leaves:data.init.filter((id,i)=>{
          const node=nodes.get(id);
          return node instanceof HTMLElement && !node.children.length && node.textContent===data.literals?.[i];
        })});
        return;
      }
      if (data.op === "css") {
        const sheet=sheets.get(data.index);
        if (sheet?.isConnected) sheet.textContent=data.css;
        position();
        return;
      }
      if (data.op === "replace") {
        for (const [id,text] of data.values) {
          const leaf=nodes.get(id);
          if (leaf?.isConnected && allowed.has(id) && !leaf.children.length) leaf.textContent=text;
        }
        position();
        return;
      }
      if (data.op === "locate") {
        // A range in an editable element would move focus out of the search field.
        if (active?.hasAttribute("data-hc-typing")) select(null);
        const target=nodes.get(data.id);
        const sel=getSelection();
        sel?.removeAllRanges();
        if (!target?.isConnected || target.children.length || target.textContent!==data.text) return;
        const run=target.firstChild;
        if (!run || run.nodeType!==3 || data.end>run.length) return;
        const match=document.createRange();
        match.setStart(run,data.start);
        match.setEnd(run,data.end);
        target.scrollIntoView({block:"center"});
        sel?.addRange(match);
        return;
      }
      const node = nodes.get(data.id);
      if (!node) return;
      if (data.op === "select") {
        if (node.isConnected) {
          select(node,data.quiet || data.center);
          node.scrollIntoView({block:data.center?"center":"nearest"});
        }
        return;
      }
      if (data.op==="text") { node.innerHTML=data.html; return; }
      if (data.op==="unwrap") {
        select(null);
        node.replaceWith(...node.childNodes);
        nodes.delete(data.id);
        return;
      }
      if (data.op === "attrs") {
        for (const name of ["id","class"]) if (Object.hasOwn(data.attrs,name)) {
          if (data.attrs[name]) node.setAttribute(name,data.attrs[name]);
          else node.removeAttribute(name);
        }
        position();
        return;
      }
      if (data.op === "insert") {
        select(null);
        const template = document.createElement("template");
        template.innerHTML = data.html;
        const root = template.content.firstElementChild;
        const all = [root,...root.querySelectorAll("*")];
        all.forEach((el,i) => {
          bind(el,data.ids[i]);
          if (!el.children.length) allowed.add(data.ids[i]);
        });
        node.after(root);
        select(root);
        if (!replay) root.scrollIntoView({block:"nearest"});
        return;
      }
      if (data.op === "format") {
        const {child,start,end,text} = data.range;
        const run = child ? node.children[child-1]?.nextSibling : node.firstChild;
        if (run?.nodeType !== 3 || run.data !== text) return;
        select(null);
        allowed.delete(data.id);
        const wrapper=document.createElement(data.tag);
        if (data.href) wrapper.setAttribute("href",data.href);
        const r=document.createRange();
        r.setStart(run,start);
        r.setEnd(run,end);
        r.surroundContents(wrapper);
        bind(wrapper,data.wrapper);
        allowed.add(data.wrapper);
        getSelection()?.removeAllRanges();
        select(node);
        return;
      }
      if (data.op === "html") {
        const focused = active === node;
        if (focused) select(null);
        node.innerHTML = data.html;
        allowed.delete(data.id);
        if (focused) select(node);
        return;
      }
      select(null);
      if (data.op === "remove") { node.remove(); return; }
      if (data.op === "duplicate") {
        const copy = node.cloneNode(true);
        const originals = [node, ...node.querySelectorAll("*")];
        [copy, ...copy.querySelectorAll("*")].forEach((child,i) => {
          const old = keys.get(originals[i]);
          if (Object.hasOwn(data.ids,old)) {
            bind(child,data.ids[old]);
            if (allowed.has(old)) allowed.add(data.ids[old]);
          }
        });
        node.after(copy);
        select(copy);
        return;
      }
      const other = nodes.get(data.other);
      if (!other || other.parentNode !== node.parentNode) return;
      if (data.op === "up") other.before(node);
      else other.after(node);
      select(node);
      if (!replay) node.scrollIntoView({block:"nearest"});
    };
  }, {once:true});
})();
