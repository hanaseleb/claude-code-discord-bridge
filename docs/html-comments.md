# Comment on a delivered HTML or Markdown file

**HTML / Markdown comments is off by default.** Turn it on under **Development preview**
in the Console. Choose **Comments** beside a thread-owned attachment in the conversation,
in Deliverables or on a decision card. HTML runs scripts in this view. Use **Preview**
for a scriptless HTML view. Markdown always displays raw HTML as text.

## Markdown attachments

Use a UTF-8 `.md` or `.markdown` file up to 10 MiB. The ownership, comment, reply,
resolution and agent API rules below apply to both formats. The Console renders Markdown
with its preview parser (markdown-it with `html: false`, then DOMPurify). It never loads
Markdown into the scripted HTML frame. The HTML-only `/view` endpoint returns 404.
The preview's image URL restrictions apply. Relative images work best when the
conversation includes the matching sibling attachment. Links stay inactive while reviewing.

Highlight text to comment. Markdown opens in text selection mode and has no mode switch.
Comments on previously selected elements remain available.

**Edit** opens the complete Markdown source alongside a live preview. Choose a heading
in **Contents** to move the cursor to its source line. On a phone, switch between
**Source** and **Preview** and swipe the formatting row to see more commands.
On a larger screen, **Preview** expands the rendered document and **Split view**
returns to editing.

Type anywhere in the source, including reference definitions. The toolbar inserts
Markdown at the cursor or formats a selection. Choose **Heading** for levels 1–6,
**Bold**, **Italic**, **Link**, **Code**, **Bulleted list**, **Numbered list**,
**Quote** or **Table**. **Find** opens CodeMirror search. If the library cannot load,
a plain text field keeps the source editable without CodeMirror search.

The arrows undo and redo unsaved changes. **Save** (Ctrl/Cmd+S) shows the diff
before **Confirm save**. The two formats share revision checks, history limits and
restore operations. An external edit causes a conflict even if only a different
section changed. The settings key and URLs retain the name `html-comments` for compatibility.

## Ask for a change

1. Highlight up to 1,000 characters. In HTML, you can also choose **Pick element**
   and click a chart, image or table cell. Check the quote shown in the Console before sending.
2. Write a request such as “Add units to both axes” and choose **Send** (Ctrl/Cmd+Enter).
   Each comment or reply can contain up to 10,000 characters. The Console saves it and
   sends the request to the conversation that delivered the file. **Thread** opens that
   conversation in a new tab. If you see **Saved, but not delivered to AI**, the comment
   is on file. Check the conversation before sending a follow-up.
3. Your messages appear on the right and AI replies on the left. The state of a comment
   is shown just above its reply box, so it stays in view in a long discussion. **AI is thinking**
   marks the first unanswered comment accepted by a running turn. **Next in line**
   and **Queued** show the remaining delivery order. A turn can receive several
   messages at once, so the agent may reply out of order. **Awaiting AI reply**
   means no live delivery is known. While the agent is thinking, the text it writes
   for that comment appears under **AI (writing)** and grows as it streams; the posted
   reply replaces it. Text the agent writes after reading another message in the same turn
   is not shown there. The agent receives the delivered file path and
   instructions to edit it in place and reply on the comment. **Your turn** appears
   when the agent replies. Click a comment to return to its location. On small screens,
   use **Comments** to show or hide the list.
4. Choose **Resolve** when satisfied. Only a person can resolve a comment. Replying to a
   resolved comment reopens it and sends the new request to the agent.

The open view checks for updates about every 2.5 seconds. When the file changes,
the Console reloads the document. The Console keeps your draft and its quote and restores your
approximate scroll position. Changes to an image alone do not trigger a reload.
Comments belong to the delivered file URL. Sending a new attachment creates a separate review.

For repeated text, the Console compares up to 64 characters on either side and uses the
previous offset to break ties. A missing quote appears under **Lost their place**.
For elements, a stable unique HTML ID works best. If a positional selector now points
to different text, the Console looks for a unique match by tag and text. Ambiguous moves
go under **Lost their place** too. An identical replacement in the same slot is
indistinguishable from the original. Check highlights after reordering duplicate rows or
charts without text.

## Edit HTML without starting an agent turn

Choose **Edit**. Filter headings on the left to jump to a section. The right panel
contains element details and inline CSS. On a phone, open the heading drawer from
the top left and use **More** for zoom, search, diff, history and the return to
comments. Scroll the formatting row sideways to reach insert commands.

**Preview** hides the editing controls without writing the file. The two curved
arrows undo and redo unsaved actions by replaying them against the same revision.
This reloads the sandbox, so document scripts may run again. Consecutive typing
is grouped. The block type is read-only. The badge counts changed source ranges.

Tap an element. Type directly in a plain text element, or use
**HTML** to change the selected element’s contents, including nested markup.
On phones the HTML field opens from the bottom. **Format HTML** indents compatible
blocks without reformatting inline text. **Apply** previews the change.
The arrows move an element among its siblings. **Duplicate** copies its source,
including any IDs, and **Delete** removes it. Check IDs when duplicating.

Select text within a single text node to apply **Emphasis**, **Bold**, **Code** or
**Link**. Select an inline formatting element and choose **Clear formatting** to
remove its wrapper while keeping its contents.
Links can use HTTP, HTTPS, mailto, a fragment or a relative path. Select a block and
choose **Insert** to add a paragraph, bulleted list, numbered list, or table after it.
Tables accept 1–20 rows and columns. Choose a location where the element is valid HTML.

The tag path selects an ancestor from the source. The element panel edits only the
selected start tag’s id and class. Pick existing classes from the chips. Duplicate
IDs trigger a warning. **CSS** previews changes to individual inline style blocks.
External stylesheets stay untouched. **Find** matches literal, case-sensitive text
inside editable source leaves. Use the arrows to step through matches and replace one
or all. Generated elements and text changed by scripts at load time are excluded.

**Save** shows the source diff. **Confirm save** writes the changed ranges and returns
to comments. **History** lists up to 20 prior versions by local time and byte size.
Choose a row to compare it with the saved file, then **Restore** to replace the file.
**Undo** opens the most recent comparison directly. Restoring also saves the current
version. Large diffs show an excerpt around the first change and are labelled as such.
If another writer changed the file, reopen it before editing again. Saving or restoring
does not notify the agent. Each file can retain up to 200 MiB of local history.

Scripts run again when the file reopens. Only edit HTML you trust.

Editing requires UTF-8 and explicit source elements. Generated nodes and elements
without a matching end tag (except void elements) have no editable range. Newly
inserted markup becomes selectable on reopening. The editor reserves `data-hc-id` and `data-hc-style`
and bounds parsing to 100,000 elements and 180 levels of nesting.

## Prepare an HTML file

Use an agent-delivered `.html` or `.htm` file up to 10 MiB. Larger files return HTTP 413
and open only in the script-free 👁 preview. The whole document is reloaded after each
rewrite, so large files open more slowly, especially on phones.
Invalid UTF-8 bytes display as replacement characters. Only thread-owned Console files
qualify. Uploads and imported attachments use the shared key `0` and have no owning agent
for this workflow. Discord CDN links and vault files are also excluded.

Embed assets or deliver images alongside the HTML in the same conversation. The Console
matches relative `<img src>` and inline CSS `url(...)` references by unique filename
(PNG, JPEG, GIF, WebP or SVG). Duplicate filenames and symlinks are skipped. Each source
image may be up to 2 MiB. The Console can insert **8 MiB of encoded data URLs in total**,
counting every occurrence, even repeated references to the same image. References that
do not fit stay unchanged and may appear broken.

## What HTML scripts can do

The [scripted frame](adr/0057-scripted-frame-for-html-comments.md) allows inline scripts
and dynamic evaluation for interactive reports. The document loads by URL into one frame
that is sandboxed twice, by the frame's `sandbox` attribute and by its response header.
Neither grants same-origin access, so scripts cannot reach the Console DOM or storage.
Fetch, WebSockets, form submissions, nested external pages and popups are blocked. The
Console's own `frame-src` stops the frame from navigating to another site, except the
draw.io origin when `CONSOLE_DRAWIO_ORIGIN` is set. The frame can still navigate to a
Console URL, which sends a GET, and WebKit includes the sign-in cookie. The frame request
authenticates with the sign-in cookie, so a browser signed in only with an API token
shows "Could not load HTML". A popup could send document text in a URL after a click.
Features that depend on storage or opening links may fail. A runaway script can freeze
the tab.

**Accepted risk (2026-12-29).** Scripts, styles, fonts and images may load from six
whole HTTPS hosts by default, including all paths and queries on each host.

- `cdn.jsdelivr.net`, `cdnjs.cloudflare.com`, `unpkg.com`
- `fonts.googleapis.com`, `fonts.gstatic.com`, `code.jquery.com`

A script can put document data in a resource URL. CDN logs may retain it along with the
client IP and request time. These hosts can also serve untrusted code. For private reports,
use the scriptless preview or restrict the list before opening Comments. At relay startup,
`CONSOLE_HTML_SCRIPT_HOSTS` replaces the defaults with space-separated `https://host`
origins. An empty value removes all external hosts. Entries with paths, ports, wildcards
or other schemes are ignored.

A document can fake a selection. The Console displays the quote as plain text and sends
it only when you submit a message. The agent receives the quote marked as untrusted data.
Comment bodies and replies stay outside the frame. The document can see anchor metadata,
including quoted text from earlier revisions.

## Agent API

Use `GET /api/html-comments?path=...` with the URL-encoded Console file path to read
the discussion. Post a reply to `/api/html-comments/{comment_id}/replies` with JSON
such as `{"thread_id":123,"text":"Added units to both axes."}`. The numeric thread ID
must match the owner. A reply and a file edit are separate operations. With the preview
off, the comment APIs return HTTP 404.
