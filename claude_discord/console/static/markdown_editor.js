// Full-document Markdown editing. The attachment viewer owns save, history and
// conflicts. Reuse the note editor's library and scroll mapping, never its Vault API.
"use strict";
window.ConsoleMarkdownEditor = ({
  initial, tr, btn, action, popup, dismiss, safeLink, renderMarkdown, formatBar,
  filter, outline, nav, viewMode, save, change,
}) => {
  const original = initial.replace(/\r\n?/g, "\n");
  const eol = initial.match(/\r\n?|\n/)?.[0] || "\n";
  const label = tr("Markdown 原文", "Markdown source");
  const area = h("textarea", {class:"hc-md-input", "aria-label":label, "data-ephemeral":"", spellcheck:"false"});
  area.value = original;
  const input = h("div", {class:"hc-md-source"}, area);
  let editor, sync, paper, timer, disposed = false, headings = [];
  const value = () => editor ? editor.value : area.value;
  const selection = () => editor ? editor.view.state.selection.main :
    {from:area.selectionStart, to:area.selectionEnd};

  function select(from, to = from) {
    if (editor) {
      const {view} = editor;
      view.dispatch({selection:{anchor:from,head:to}, effects:view.constructor.scrollIntoView(from,{y:"center"})});
      editor.focus();
    } else {
      area.focus();
      area.setSelectionRange(from,to);
      const line = area.value.slice(0,from).split("\n").length;
      area.scrollTop = (line-1) * parseFloat(getComputedStyle(area).lineHeight);
    }
  }
  function replace(from,to,insert,offset=insert.length,length=0) {
    const anchor=from+offset, head=anchor+length;
    if (editor) {
      editor.view.dispatch({changes:{from,to,insert},selection:{anchor,head},scrollIntoView:true,userEvent:"input.format"});
      editor.focus();
    } else {
      area.focus();
      area.setSelectionRange(from,to);
      if (!document.execCommand("insertText",false,insert)) area.setRangeText(insert,from,to);
      area.setSelectionRange(anchor,head);
      changed();
    }
  }

  // Route buttons through the same keymap as typing, so undo groups, keyboard
  // edits and toolbar commands share one CodeMirror history.
  function command(key, shift=false) {
    if (!editor) {
      area.focus();
      document.execCommand(shift ? "redo" : "undo");
      return;
    }
    editor.focus();
    const mac = /Mac|iPhone|iPad|iPod/.test(navigator.platform);
    editor.view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", {
      key,code:"Key"+key.toUpperCase(),ctrlKey:!mac,metaKey:mac,shiftKey:shift,
      bubbles:true,cancelable:true,composed:true,
    }));
  }

  function wrap(mark, placeholder) {
    const {from,to}=selection(), text=value().slice(from,to) || placeholder;
    if (mark==="`") {
      const size=(text.match(/`+/g)||[]).reduce((n,s)=>Math.max(n,s.length+1),1);
      mark="`".repeat(size);
      const pad=/^`|`$/.test(text) ? " " : "";
      return replace(from,to,mark+pad+text+pad+mark,mark.length+pad.length,text.length);
    }
    replace(from,to,mark+text+mark,mark.length,text.length);
  }
  function lines(prefix) {
    const {from,to}=selection(), text=value();
    const start=from ? text.lastIndexOf("\n",from-1)+1 : 0;
    const stop=text.indexOf("\n",to>from && text[to-1]==="\n" ? to-1 : to);
    const end=stop===-1 ? text.length : stop;
    const result=text.slice(start,end).split("\n").map((line,i)=>{
      const marker=prefix==="ol" ? (i+1)+". " : prefix;
      const clean=marker.startsWith("#") ? line.replace(/^#{1,6}\s+/,"") :
        marker==="> " ? line : line.replace(/^(?:[-+*]|\d+[.)])\s+/,"");
      return marker+clean;
    }).join("\n");
    replace(start,end,result);
  }
  function heading() {
    popup(tr("見出しのレベル","Heading level"),h("div",{class:"hc-insert"},
      ...[1,2,3,4,5,6].map(n=>btn(tr("見出し "+n,"Heading "+n),()=>{
        dismiss();
        lines("#".repeat(n)+" ");
      }))));
  }
  function link() {
    const {from,to}=selection();
    const title=h("input",{"aria-label":tr("表示する文字","Link text"),value:value().slice(from,to)});
    const url=h("input",{type:"url","aria-label":"URL",placeholder:"https://…"});
    const warning=h("div",{class:"hc-error",role:"alert"});
    popup(tr("リンク","Link"),h("label",{},tr("表示する文字","Link text"),title),
      h("label",{},"URL",url),warning,btn(tr("リンクを挿入","Insert link"),()=>{
        const href=url.value.trim();
        if (!safeLink(href)) { warning.textContent=tr("URLを確認してください","Check the URL"); return; }
        const text=(title.value.trim()||href).replace(/[[\]\\]/g,"\\$&");
        dismiss();
        replace(from,to,"["+text+"]("+href.replaceAll(" ","%20").replaceAll("(","%28").replaceAll(")","%29")+")");
      }));
    (title.value ? url : title).focus();
  }
  function table() {
    const {from,to}=selection();
    const field=(name,n)=>h("input",{type:"number",min:1,max:20,value:n,"aria-label":name});
    const rows=field(tr("行","Rows"),3), cols=field(tr("列","Columns"),2);
    const warning=h("div",{class:"hc-error",role:"alert"});
    popup(tr("表","Table"),h("div",{class:"hc-insert"},h("label",{},tr("行","Rows"),rows),
      h("label",{},tr("列","Columns"),cols)),warning,btn(tr("表を挿入","Insert table"),()=>{
        if (![rows,cols].every(el=>el.value && el.validity.valid)) {
          warning.textContent=tr("行・列は1〜20の整数です","Use 1–20 rows and columns");
          return;
        }
        const row=fn=>"| "+Array.from({length:cols.valueAsNumber},(_,i)=>fn(i+1)).join(" | ")+" |";
        const first=tr("列 1","Column 1");
        const content=[row(i=>tr("列 ","Column ")+i),row(()=>"---"),
          ...Array.from({length:rows.valueAsNumber},()=>row(()=>" "))].join("\n");
        const before=from ? "\n\n" : "";
        dismiss();
        replace(from,to,before+content+"\n\n",before.length+2,first.length);
      }));
  }
  const buttons=[
    action("↶",tr("元に戻す","Undo edit"),()=>command("z")),
    action("↷",tr("やり直し","Redo edit"),()=>command("z",true)),
    btn(tr("見出し","Heading"),heading),
    btn(tr("太字","Bold"),()=>wrap("**",tr("太字","Bold"))),
    btn(tr("斜体","Italic"),()=>wrap("*",tr("斜体","Italic"))),
    btn(tr("リンク","Link"),link),
    btn(tr("コード","Code"),()=>wrap("`",tr("コード","Code"))),
    btn(tr("箇条書き","Bulleted list"),()=>lines("- ")),
    btn(tr("番号付きリスト","Numbered list"),()=>lines("ol")),
    btn(tr("引用","Quote"),()=>lines("> ")),
    btn(tr("表","Table"),table),
    btn(tr("検索","Find"),()=>command("f")),
  ];
  buttons.at(-1).hidden=true;
  formatBar.replaceChildren(...buttons);

  function drawOutline() {
    const q=filter.value.toLowerCase(), frag=document.createDocumentFragment();
    let i=0;
    for (const {text,level,line} of headings) {
      i++;
      if (!text.toLowerCase().includes(q)) continue;
      const item=btn(text,()=>{
        nav.classList.remove("open");
        viewMode(false);
        select(editor ? editor.view.state.doc.line(Math.min(line,editor.view.state.doc.lines)).from :
          area.value.split("\n",line-1).reduce((sum,s)=>sum+s.length+1,0));
      });
      item.dataset.level=level;
      item.dataset.num=String(i).padStart(2,"0");
      item.title=text;
      frag.append(item);
    }
    if (!frag.childNodes.length) frag.append(h("p",{text:q?tr("該当なし","No matches"):tr("見出しなし","No headings")}));
    outline.replaceChildren(frag);
  }
  function draw() {
    clearTimeout(timer);
    if (!paper || disposed) return;
    const blocks=[];
    renderMarkdown(paper,value(),tokens=>{
      for (const token of tokens) if (!token.level && token.map && !token.hidden) blocks.push(token.map[0]+1);
    });
    headings=[];
    Array.from(paper.children).forEach((el,i)=>{
      if (!blocks[i]) return;
      el.dataset.line=blocks[i];
      if (/^H[1-6]$/.test(el.tagName)) headings.push({
        line:blocks[i],level:el.tagName[1],text:el.textContent.trim().slice(0,160)||tr("無題","Untitled"),
      });
    });
    drawOutline();
    sync.fromEditor();
  }
  function changed() {
    change(value()!==original);
    clearTimeout(timer);
    timer=setTimeout(draw,180);
  }
  function mode(preview) {
    if (!paper) return;
    if (preview) draw();
    else requestAnimationFrame(()=>{ if (!disposed) editor?.view.requestMeasure(); });
  }
  async function mount(stage,view,body) {
    paper=body;
    const pane=(name,content)=>h("section",{class:"hc-md-pane","aria-label":name},
      h("div",{class:"hc-md-label",text:name}),content);
    stage.replaceChildren(h("div",{class:"hc-md-split"},pane(tr("原文","Source"),input),
      pane(tr("プレビュー","Preview"),view)));
    sync=ConsoleNoteEdit.syncScroll(view);
    sync.use({element:area});
    area.addEventListener("scroll",sync.fromEditor);
    area.addEventListener("input",changed);
    area.addEventListener("keydown",e=>{
      if ((e.ctrlKey||e.metaKey) && e.key.toLowerCase()==="s") { e.preventDefault(); save(); }
    });
    draw();
    let lib;
    try { lib=await ConsoleNoteEdit.loadLibrary(); } catch { return; }
    if (!input.isConnected || disposed || area.value!==original || document.activeElement===area) return;
    const holder=h("div",{class:"hc-md-cm"});
    input.append(holder);
    editor=lib.create(holder,{doc:area.value,onSave:save,onChange:changed,onScroll:sync.fromEditor});
    editor.view.contentDOM.setAttribute("aria-label",label);
    editor.view.contentDOM.style.fontSize="16px";
    editor.view.contentDOM.style.paddingInline="10px";
    editor.view.scrollDOM.tabIndex=0;
    editor.view.scrollDOM.setAttribute("aria-label",label);
    editor.view.scrollDOM.style.overflow="auto";
    area.hidden=true;
    sync.use(editor);
    buttons.at(-1).hidden=false;
  }
  return {
    mount, mode, outline:drawOutline,
    get source() {
      const text=value();
      return text===original ? initial : text.replaceAll("\n",eol);
    },
    destroy() { disposed=true; clearTimeout(timer); editor?.destroy(); },
  };
};
