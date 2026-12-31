// Keep the original source, including gaps, reference definitions and line endings.
// A list, table or quote owns its nested tokens. Only edit non-overlapping ranges.
"use strict";
window.ConsoleMarkdownDraft = (initial, tr) => {
  let source = initial;
  const eol = initial.match(/\r\n?|\n/)?.[0] || "\n";
  const nodes = new Map();
  const normalize = text => text.replace(/\r\n?|\n/g, eol);
  const neighbor = (node, offset) => nodes.get(node.id + offset);

  function mount(container, render) {
    const starts = [0];
    for (const m of source.matchAll(/\r\n?|\n/g)) starts.push(m.index + m[0].length);
    let blocks;
    render(container, source, tokens => {
      blocks = tokens.filter(t => !t.level && t.map && !t.hidden);
    });
    nodes.clear();
    // With html:false every rendered top-level token has exactly one element,
    // including fenced code (the outer pre). Fail closed if a plugin changes this.
    if (blocks.length !== container.children.length) throw Error(tr("行範囲を特定できません","Cannot map source lines"));
    if (!blocks.length) {
      container.append(h("p",{text:tr("本文を入力","Start writing")}));
      blocks.push({map:[0,starts.length]});
    }
    blocks.forEach(({map:[first,last]},id) => {
      const element = container.children[id];
      const start = starts[first];
      // A loose list's map may include blank lines separating it from the next block.
      while (last > first + 1 && !source.slice(starts[last-1], starts[last]).trim()) last--;
      const raw = source.slice(start, starts[last]).replace(/(?:\r\n?|\n)$/, "");
      const node = {id, element, tag:element.localName, first:first+1, last, start, end:start+raw.length, raw};
      nodes.set(id,node);
      element.dataset.block = id;
      element.tabIndex = 0;
    });
  }

  function insert(tag, rows, cols) {
    const many = (n,fn) => Array.from({length:n},(_,i)=>fn(i+1));
    if (tag === "p") return tr("新しい段落","New paragraph");
    if (tag !== "table") return many(3,i=>(tag==="ul" ? "- " : i+". ")+tr("項目 ","Item ")+i).join(eol);
    const row = fn => "| " + many(cols,fn).join(" | ") + " |";
    return [row(i=>tr("列 ","Column ")+i),row(()=>"---"),...many(rows,r=>row(c=>r+"–"+c))].join(eol);
  }

  function change(node, op, value) {
    let {start,end,raw,id} = node;
    let after = raw;
    if (op === "edit") after = normalize(value);
    else if (op === "remove") after = "";
    else if (op === "duplicate" || op === "insert") {
      start = end;
      after = eol + eol + (op === "duplicate" ? raw : value);
      id++;
    } else {
      const other = neighbor(node, op==="up" ? -1 : 1);
      if (!other) return;
      const [left,right] = op==="up" ? [other,node] : [node,other];
      start = left.start;
      end = right.end;
      after = right.raw + source.slice(left.end,right.start) + left.raw;
      id = other.id;
    }
    const before = source.slice(start,end);
    if (before !== after) return {op:"markdown",start,before,after,id,previous:node.id};
  }

  // Replace only the ranges counted by Find. Preserve hidden reference definitions
  // and mixed line endings between them.
  function replaceAll(groups,needle,value) {
    const first=groups[0].node, last=groups.at(-1).node;
    let cursor=first.start;
    const chunks=[];
    for (const {node,text} of groups) {
      chunks.push(source.slice(cursor,node.start),text.replaceAll(needle,()=>value));
      cursor=node.end;
    }
    const before=source.slice(first.start,last.end), after=chunks.join("");
    if (before!==after) return {op:"markdown",start:first.start,before,after,id:first.id,previous:first.id};
  }

  function replay(msg, forward) {
    const {start,before,after} = msg;
    const [from,to] = forward ? [before,after] : [after,before];
    source = source.slice(0,start) + to + source.slice(start+from.length);
  }
  return {nodes,mount,neighbor,insert,change,replaceAll,replay,get source(){return source;},get dirty(){return source!==initial;}};
};
