(function attach(view, callback) {
  'use strict';

  function findQuote(text, {exact, prefix = '', suffix = '', start = 0}) {
    if (!exact) return null;
    let best = null, score = -1;
    for (let i = text.indexOf(exact); i !== -1; i = text.indexOf(exact, i + 1)) {
      const end = i + exact.length;
      let left = 0, right = 0;
      while (left < prefix.length && text[i - left - 1] === prefix[prefix.length - left - 1]) left++;
      while (right < suffix.length && text[end + right] === suffix[right]) right++;
      const match = left + right;
      if (match > score || (match === score && Math.abs(i - start) < Math.abs(best.start - start))) {
        best = {start: i, end};
        score = match;
      }
    }
    return best;
  }

  if (typeof module !== 'undefined') {
    module.exports = {findQuote};
    return;
  }

  // In the Console, attach from the parent to a scriptless Markdown document.
  // In HTML the relay injects this file inline before document scripts.
  if (!view && document.currentScript?.src) {
    window.ConsoleDocumentOverlay = attach;
    return;
  }

  const host = window.top;
  const post = host.postMessage.bind(host);
  const send = callback || (data => post(data, '*'));
  const viewport = view || window;
  const listen = viewport.addEventListener.bind(viewport);
  const selection = window.getSelection.bind(window);
  const root = view || document.documentElement;
  const content = () => view ? view.firstElementChild : document.body;
  const scope = view ? content() : document;
  const height = () => view ? view.clientHeight : innerHeight;
  const scrollTop = () => view ? view.scrollTop : scrollY;
  const colors = {needs_agent: '#fbbf24', needs_person: '#38bdf8', resolved: '#94a3b8'};
  const native = CSS.highlights && window.Highlight;
  const layer = document.createElement('div');
  layer.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden';
  const boxes = layer.attachShadow({mode:'closed'});
  const placed = new Map();
  let picking = false, hovered = null;

  // Keep offsets in the same UTF-16 units used by DOM Range and indexOf.
  function bodyText() {
    const walker = document.createTreeWalker(content(), NodeFilter.SHOW_TEXT);
    const nodes = [];
    let text = '';
    for (let node; (node = walker.nextNode());) {
      if (!node.length || node.parentElement.closest('script,style')) continue;
      nodes.push({node, offset:text.length});
      text += node.data;
    }
    return {text, nodes};
  }

  function quoteRange({text, nodes}, anchor) {
    const match = findQuote(text, anchor);
    if (!match) return null;
    const first = nodes.find(n => n.offset + n.node.length > match.start);
    const last = nodes.find(n => n.offset + n.node.length >= match.end);
    const range = new Range();
    range.setStart(first.node, match.start - first.offset);
    range.setEnd(last.node, match.end - last.offset);
    return range;
  }

  const rect = ({x, y, width, height}) => [x, y, width, height];
  const clip = (text, limit) => text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');

  function select() {
    const sel = selection();
    if (picking || !sel?.rangeCount || sel.isCollapsed) return;
    if (view && (!content().contains(sel.anchorNode) || !content().contains(sel.focusNode))) return;
    const range = sel.getRangeAt(0);
    const {text, nodes} = bodyText();
    // Endpoints can be element boundaries, e.g. selectNodeContents().
    const selected = nodes.filter(n => range.intersectsNode(n.node));
    if (!selected.length) return;
    const first = selected[0], last = selected.at(-1);
    const start = first.offset + (range.startContainer === first.node ? range.startOffset : 0);
    const end = last.offset + (range.endContainer === last.node ? range.endOffset : last.node.length);
    const exact = text.slice(start, end);
    if (!exact.trim() || exact.length > 1000) return;
    const prefix = text.slice(Math.max(0, start - 64), start).replace(/^[\uDC00-\uDFFF]/, '');
    const suffix = clip(text.slice(end, end + 64), 64);
    send({type:'select', anchor:{kind:'text', exact, prefix, suffix, start}, rect:rect(range.getBoundingClientRect())});
  }

  function selectorFor(element) {
    const parts = [];
    for (let node = element; node && (!view || node !== content()); node = node.parentElement) {
      if (node.id && scope.querySelectorAll('#' + CSS.escape(node.id)).length === 1) {
        parts.unshift('#' + CSS.escape(node.id));
        break;
      }
      let index = 1;
      for (let prev = node.previousElementSibling; prev; prev = prev.previousElementSibling) {
        if (prev.localName === node.localName) index++;
      }
      parts.unshift(CSS.escape(node.localName) + ':nth-of-type(' + index + ')');
    }
    return parts.join('>');
  }

  const clamp = n => Math.max(0, Math.min(1, n));
  const scroller = () => view || document.scrollingElement || root;
  function elementText(element) {
    if (element === root || element === content()) return "";
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let value = "";
    for (let node; (node = walker.nextNode());) {
      if (node.parentElement.closest("script,style,noscript,template")) continue;
      value += value ? node.data : node.data.trimStart();
      if (value.length >= 400) break;
    }
    return clip(value.trim(), 200);
  }
  function pick(element) {
    const selector = selectorFor(element), tag = element.localName;
    if (selector.length > 500 || tag.length > 32) return;
    const text = elementText(element);
    const bounds = rect(element.getBoundingClientRect());
    const [x, y, w, h] = bounds;
    const {scrollWidth, scrollHeight} = scroller();
    const left = view ? view.scrollLeft - view.getBoundingClientRect().left : scrollX;
    const top = scrollTop() - (view?.getBoundingClientRect().top || 0);
    const box = [(x + left) / scrollWidth, (y + top) / scrollHeight,
      w / scrollWidth, h / scrollHeight].map(clamp);
    setMode(false);
    send({type:'pick', anchor:{kind:'element', selector, tag, text, box}, rect:bounds});
  }

  function elementFor({selector, tag, text}) {
    try {
      const element = scope.querySelector(selector);
      const candidate = element?.localName === tag && element !== layer ? element : null;
      // An inserted sibling can silently redirect a positional selector.
      if (candidate === root || candidate === content() || !text || !selector.includes(':nth-of-type(') ||
          (candidate && elementText(candidate) === text)) return candidate;
      let match = null;
      for (const node of scope.getElementsByTagName(tag)) {
        if (node === layer || node.localName !== tag || elementText(node) !== text) continue;
        if (match) return null;
        match = node;
      }
      return match;
    } catch {
      return null; // A selector stored by another client may be invalid.
    }
  }

  function drawBox({left, top, width, height}, color, outline) {
    if (view) {
      const bounds = view.getBoundingClientRect();
      left -= bounds.left;
      top -= bounds.top;
    }
    const box = document.createElement('div');
    box.style.cssText = 'position:absolute;left:' + left + 'px;top:' + top + 'px;width:' + width +
      'px;height:' + height + 'px;' + (outline ? 'outline:2px solid ' + color : 'background:' + color + '66');
    boxes.append(box);
  }

  function draw() {
    boxes.replaceChildren();
    if (view) {
      const bounds = view.getBoundingClientRect();
      Object.assign(layer.style, {left:bounds.left+'px', top:bounds.top+'px',
        width:bounds.width+'px', height:bounds.height+'px'});
    }
    for (const {target, status} of placed.values()) {
      if (target instanceof Range) {
        if (!native) for (const r of target.getClientRects()) drawBox(r, colors[status], false);
      } else drawBox(target.getBoundingClientRect(), colors[status], true);
    }
    if (hovered) drawBox(hovered.getBoundingClientRect(), '#2563eb', true);
  }

  function place(comments) {
    const body = bodyText(), missing = [];
    placed.clear();
    const groups = new Map();
    if (native) for (const status of Object.keys(colors)) groups.set(status, new Highlight());
    for (const {id, anchor, status} of comments) {
      const target = anchor.kind === 'text' ? quoteRange(body, anchor) : elementFor(anchor);
      if (!target) {
        missing.push(id);
        continue;
      }
      placed.set(id, {target, status});
      if (target instanceof Range) groups.get(status)?.add(target);
    }
    for (const [status, group] of groups) CSS.highlights.set('console-' + status, group);
    draw();
    send({type:'placed', found:[...placed.keys()], missing});
  }

  function setMode(active) {
    picking = active;
    hovered = null;
    draw();
  }

  listen('mouseup', select, true);
  listen('touchend', select, true);
  listen('pointerover', event => {
    if (!picking) return;
    if (view && !content().contains(event.target)) return;
    hovered = event.target;
    draw();
  }, true);
  listen('keydown', event => {
    if (picking && event.key === 'Escape') {
      event.preventDefault();
      setMode(false);
      send({type:'cancel'});
    }
  }, true);
  listen('click', event => {
    if (view && !content().contains(event.target)) return;
    if (picking) {
      event.preventDefault();
      event.stopImmediatePropagation();
      pick(event.target);
      return;
    }
    if (!selection()?.isCollapsed) return;
    for (const [id, {target}] of placed) {
      for (const r of target.getClientRects()) {
        if (event.clientX >= r.left && event.clientX <= r.right &&
            event.clientY >= r.top && event.clientY <= r.bottom) {
          send({type:'focus', id});
          return;
        }
      }
    }
  }, true);

  function command(data) {
    const max = Math.max(0, scroller().scrollHeight - height());
    switch (data.action) {
      case 'mode': setMode(data.mode === 'pick'); break;
      case 'anchors': place(data.comments); break;
      case 'getScroll': send({type:'scroll', ratio:max ? clamp(scrollTop() / max) : 0}); break;
      case 'scroll': {
        if (data.id != null) {
          const target = placed.get(data.id)?.target;
          if (!target) return;
          const r = target.getBoundingClientRect();
          viewport.scrollBy(0, r.top - (view?.getBoundingClientRect().top || 0) + (r.height - height()) / 2);
        } else if (Number.isFinite(data.ratio)) viewport.scrollTo(0, clamp(data.ratio) * max);
        break;
      }
    }
  }
  if (!view) listen('message', ({source, data}) => {
    if (source === host && data) command(data);
  });
  listen('scroll', draw, true);
  listen('resize', draw);
  const observer = new ResizeObserver(draw);
  function ready() {
    if (native && !callback) {
      const style = document.createElement('style');
      style.textContent = Object.entries(colors).map(([status, color]) =>
        '::highlight(console-' + status + '){background-color:' + color + '66}').join('\n');
      root.append(style);
    }
    root.append(layer);
    observer.observe(content());
    send({type:'ready', height:scroller().scrollHeight});
  }
  if (!view) return listen('load', ready, {once:true});
  return {ready, command, close() {
    observer.disconnect();
    for (const status of Object.keys(colors)) CSS.highlights?.delete('console-' + status);
  }};
})();
