// Establish the channel before any document script. Only the parent owns source and writes.
(() => {
  "use strict";
  const {port1, port2} = new MessageChannel();
  parent.postMessage({type:"editor"}, "*", [port2]);
  const send = port1.postMessage.bind(port1);
  const nodes = new Map(), keys = new WeakMap();
  let active, outline, allowed;
  function bind(node, id) {
    nodes.set(id, node);
    keys.set(node, id);
    node.removeAttribute("data-hc-id");
  }
  function position() {
    if (!active) return;
    const r = active.getBoundingClientRect();
    Object.assign(outline.style, {left:r.left+"px", top:r.top+"px", width:r.width+"px", height:r.height+"px"});
  }
  function select(node) {
    if (active && active.hasAttribute("data-hc-typing")) {
      active.removeAttribute("contenteditable");
      active.removeAttribute("data-hc-typing");
    }
    active = node;
    outline.hidden = !node;
    if (!node) return;
    position();
    const id = keys.get(node);
    const canType = allowed.has(id) && !node.children.length && node instanceof HTMLElement;
    if (canType) {
      node.setAttribute("contenteditable","plaintext-only");
      node.setAttribute("data-hc-typing","");
      node.focus({preventScroll:true});
    }
    send({id, canType});
  }
  document.addEventListener("selectionchange", () => {
    if (!allowed) return;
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
      send({id:keys.get(active), text:active.textContent});
  }, true);
  addEventListener("beforeinput", e => {
    if (e.inputType === "insertParagraph" || e.inputType === "insertLineBreak") e.preventDefault();
  }, true);
  addEventListener("load", () => {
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
    outline.style.cssText = "position:fixed;pointer-events:none;outline:2px solid #0875e1;z-index:2147483647";
    outline.hidden = true;
    document.body.append(outline);
    addEventListener("scroll", position, true);
    addEventListener("resize", position);
    port1.onmessage = ({data}) => {
      if (data.init) {
        allowed = new Set(data.init);
        scrollTo(0, data.ratio * Math.max(0, document.documentElement.scrollHeight-innerHeight));
        send({ready:true});
        return;
      }
      const node = nodes.get(data.id);
      if (!node) return;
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
        root.scrollIntoView({block:"nearest"});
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
      node.scrollIntoView({block:"nearest"});
    };
  }, {once:true});
})();
