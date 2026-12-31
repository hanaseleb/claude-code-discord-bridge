"""Edit explicit source elements, never serialize the live review DOM."""

from __future__ import annotations

import difflib
import hashlib
import re
import tempfile
import time
from array import array
from dataclasses import dataclass
from html import escape
from html.parser import HTMLParser
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from ..html_comment import MARKDOWN_EXTENSIONS

LIMIT = 10 * 1024 * 1024
_VOID = {
    "area",
    "base",
    "br",
    "col",
    "embed",
    "hr",
    "img",
    "input",
    "link",
    "meta",
    "param",
    "source",
    "track",
    "wbr",
}
_SKIP = {
    "html",
    "head",
    "body",
    "script",
    "style",
    "title",
    "textarea",
    "template",
    "noscript",
    "iframe",
    "xmp",
    "noembed",
    "noframes",
}


_OPAQUE = _SKIP - {"html", "body"}


@dataclass(slots=True)
class Span:
    start: int
    inner: int
    stop: int
    end: int
    tag: str
    attrs: dict[str, str] | None = None


def safe_link(value: str) -> bool:
    url = value.strip()
    if not url or re.search(r"[\x00-\x1f\x7f\\]", url) or url.startswith("//"):
        return False
    try:
        parsed = urlsplit(url)
        if parsed.scheme in {"http", "https"}:
            return bool(parsed.hostname) and not any(c.isspace() for c in parsed.netloc)
        if parsed.scheme == "mailto":
            return bool(parsed.path) and not parsed.netloc
        return not parsed.scheme and ":" not in re.split("[/?#]", url, maxsplit=1)[0]
    except ValueError:
        return False


# Scan from the end of the tag name. A quoted value can itself contain "id=".
_FIELD = re.compile(
    r"""(?P<gap>[ \r\n\t\f]+)(?P<key>[^ \r\n\t\f"'<>/=]+)"""
    r"""(?:[ \r\n\t\f]*=[ \r\n\t\f]*(?P<value>"[^"]*"|'[^']*'|[^ \r\n\t\f"'=<>\x60]+))?"""
)
_BAD_FIELD = re.compile(r"""['"<>\x00-\x1f\x7f-\x9f]""")


def update_attributes(tag: str, opening: str, changes: Any) -> str:
    if not isinstance(changes, dict) or not changes or not changes.keys() <= {"id", "class"}:
        raise ValueError
    pending = {}
    for name, value in changes.items():
        if (
            not isinstance(value, str)
            or _BAD_FIELD.search(value)
            or (name == "id" and any(c.isspace() for c in value))
        ):
            raise ValueError
        pending[name] = escape(value, quote=False)
    pos = 1 + len(tag)
    result = [opening[:pos]]
    while match := _FIELD.match(opening, pos):
        key = match["key"].lower()
        pos = match.end()
        if key not in changes:
            result.append(match[0])
            continue
        if key not in pending:
            raise ValueError
        value = pending.pop(key)
        if not value:
            continue
        if match["value"] is None:
            result.append(match[0] + '="' + value + '"')
        else:
            quote = match["value"][0] if match["value"][0] in "\"'" else '"'
            result.append(opening[match.start() : match.start("value")] + quote + value + quote)
    if not re.fullmatch(r"[ \r\n\t\f]*/?>", opening[pos:]):
        raise ValueError
    for key, value in pending.items():
        if value:
            result.append(f' {key}="{value}"')
    return "".join(result) + opening[pos:]


class Source(HTMLParser):
    def __init__(self, html: str):
        super().__init__(convert_charrefs=False)
        self.html = html
        self.unsafe: list[str] = []
        self.lines = array("I", [0])
        self.lines.extend(m.end() for m in re.finditer("\n", html))
        self.stack: list[Span] = []
        self.spans: list[Span] = []
        self.styles: list[Span] = []
        try:
            self.feed(html)
            self.close()
        except AssertionError as exc:
            raise ValueError("Invalid markup") from exc
        self.spans = [s for s in self.spans if s.end]
        self.styles = [s for s in self.styles if s.end]

    def _offset(self) -> int:
        line, col = self.getpos()
        return self.lines[line - 1] + col

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self._open(tag, tag in _VOID, attrs)

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self._open(tag, True, attrs)

    def _open(self, tag: str, closed: bool, attrs: list[tuple[str, str | None]]) -> None:
        if tag in {"a", "area"}:
            self.unsafe.extend(
                v or "" for k, v in attrs if k in {"href", "xlink:href"} and not safe_link(v or "")
            )
        if any(k in {"data-hc-id", "data-hc-style"} for k, _ in attrs):
            raise ValueError("Reserved editor attribute")
        start = self._offset()
        inner = start + len(self.get_starttag_text() or "")
        span = Span(start, inner, inner, inner if closed else 0, tag)
        if len(self.stack) > 180 or len(self.spans) + len(self.styles) >= 100000:
            raise ValueError("Document too complex")
        if tag not in _SKIP and not any(s.tag in _OPAQUE for s in self.stack):
            span.attrs = {k: v or "" for k, v in attrs if k in {"id", "class"}} or None
            self.spans.append(span)
        elif (
            tag == "style"
            and not closed
            and not any(s.tag in _OPAQUE - {"head"} for s in self.stack)
        ):
            self.styles.append(span)
        if not closed:
            self.stack.append(span)

    def handle_endtag(self, tag: str) -> None:
        for i in reversed(range(len(self.stack))):
            span = self.stack[i]
            if span.tag == tag:
                del self.stack[i:]
                span.stop = self._offset()
                span.end = self.html.index(">", span.stop) + 1
                break

    def marked(self) -> str:
        chunks = []
        cursor = 0
        marks = [(s.start + 1 + len(s.tag), "id", i) for i, s in enumerate(self.spans)]
        marks.extend((s.start + 6, "style", i) for i, s in enumerate(self.styles))
        for pos, kind, i in sorted(marks):
            chunks.extend((self.html[cursor:pos], f' data-hc-{kind}="{i}"'))
            cursor = pos
        return "".join([*chunks, self.html[cursor:]])

    def tree(self) -> list[Any]:
        # Strings are literal gaps (including script bodies). Each node owns one source slot.
        index = 0

        def parts(start: int, end: int) -> list[Any]:
            nonlocal index
            result = []
            while index < len(self.spans) and self.spans[index].start < end:
                i = index
                s = self.spans[i]
                index += 1
                result.extend(
                    (
                        self.html[start : s.start],
                        dict(
                            id=i,
                            tag=s.tag,
                            attrs=s.attrs or {},
                            opening=self.html[s.start : s.inner],
                            parts=parts(s.inner, s.stop),
                            closing=self.html[s.stop : s.end],
                        ),
                    )
                )
                start = s.end
            result.append(self.html[start:end])
            return result

        return parts(0, len(self.html))

    def css(self) -> list[str]:
        return [self.html[s.inner : s.stop] for s in self.styles]

    def opening(self, index: Any, values: Any) -> str:
        if type(index) is not int or not 0 <= index < len(self.spans):
            raise ValueError
        s = self.spans[index]
        return update_attributes(s.tag, self.html[s.start : s.inner], values)

    def patch(self, patches: Any) -> bytes:
        if not isinstance(patches, list) or not 0 < len(patches) <= len(self.spans):
            raise ValueError
        cursor = 0
        chunks = []
        last = -1
        for pair in patches:
            if not isinstance(pair, list) or len(pair) != 2:
                raise ValueError
            i, value = pair
            if type(i) is not int or not last < i < len(self.spans):
                raise ValueError
            last = i
            s = self.spans[i]
            if s.start < cursor:
                raise ValueError
            if isinstance(value, str) and "\0" not in value:
                chunks.extend((self.html[cursor : s.start], value))
                cursor = s.end
                continue
            if not isinstance(value, dict) or not value or not value.keys() <= {"attrs", "text"}:
                raise ValueError
            if "attrs" in value:
                chunks.extend((self.html[cursor : s.start], self.opening(i, value["attrs"])))
                cursor = s.inner
            if "text" in value:
                text = value["text"]
                if (
                    not isinstance(text, str)
                    or "\0" in text
                    or s.end == s.stop
                    or "<" in self.html[s.inner : s.stop]
                ):
                    raise ValueError
                chunks.extend((self.html[cursor : s.inner], escape(text, quote=False)))
                cursor = s.stop
        return "".join([*chunks, self.html[cursor:]]).encode()

    def patch_styles(self, changes: Any) -> bytes:
        if not isinstance(changes, list) or not 0 < len(changes) <= len(self.styles):
            raise ValueError
        cursor = 0
        chunks = []
        for pair in changes:
            if not isinstance(pair, list) or len(pair) != 2:
                raise ValueError
            i, css = pair
            if (
                type(i) is not int
                or not 0 <= i < len(self.styles)
                or not isinstance(css, str)
                or "\0" in css
                or "</style" in css.lower()
            ):
                raise ValueError
            s = self.styles[i]
            if s.start < cursor:
                raise ValueError
            chunks.extend((self.html[cursor : s.inner], css))
            cursor = s.stop
        return "".join([*chunks, self.html[cursor:]]).encode()


def read(file: Path) -> bytes:
    with file.open("rb") as stream:
        data = stream.read(LIMIT + 1)
    if len(data) > LIMIT:
        raise OverflowError
    return data


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _backup(file: Path) -> Path:
    # Outside all deliverable token directories. Bind the snapshot to the saved revision.
    return file.parents[2] / (".hc-undo-" + digest(str(file).encode()))


def _atomic(file: Path, data: bytes, expected: bytes | None = None) -> None:
    with tempfile.NamedTemporaryFile(dir=file.parent, delete=False) as stream:
        temp = Path(stream.name)
        try:
            stream.write(data)
            stream.close()
            if expected is not None:
                temp.chmod(file.stat().st_mode & 0o777)
                if file.resolve() != file or read(file) != expected:
                    raise FileExistsError
            temp.replace(file)
        finally:
            temp.unlink(missing_ok=True)


_HISTORY_LIMIT = 20
_VERSION = re.compile(r"([0-9]{19})-([0-9a-f]{64})-([0-9a-f]{64})")


def _folder(file: Path) -> Path:
    return file.parents[2] / (".hc-versions-" + digest(str(file).encode()))


@dataclass
class Snapshot:
    path: Path
    stamp: int
    after: str
    before: str
    size: int

    def info(self) -> dict[str, Any]:
        return {
            "id": self.path.name if self.before else "legacy",
            "time": self.stamp // 1000000,
            "size": self.size,
        }

    def load(self) -> bytes:
        if self.path.is_symlink() or self.path.resolve() != self.path:
            raise ValueError
        if self.before:
            data = read(self.path)
            if digest(data) != self.before:
                raise ValueError
        else:
            with self.path.open("rb") as stream:
                if stream.read(64) != self.after.encode():
                    raise FileExistsError
                data = stream.read(LIMIT + 1)
        return data


def _history(file: Path) -> list[Snapshot]:
    folder = _folder(file)
    if folder.is_symlink() or folder.resolve() != folder:
        raise ValueError
    versions = []
    if folder.exists():
        for path in folder.iterdir():
            match = _VERSION.fullmatch(path.name)
            if not match:
                continue
            if path.is_symlink() or not path.is_file():
                raise ValueError
            versions.append(Snapshot(path, int(match[1]), match[2], match[3], path.stat().st_size))
    legacy = _backup(file)
    if legacy.is_symlink():
        raise ValueError
    if legacy.is_file():
        with legacy.open("rb") as stream:
            after = stream.read(64).decode("ascii")
        if not re.fullmatch("[a-f0-9]{64}", after):
            raise ValueError
        stat = legacy.stat()
        versions.append(Snapshot(legacy, stat.st_mtime_ns, after, "", stat.st_size - 64))
    return sorted(versions, key=lambda v: v.stamp, reverse=True)


def _diff(raw: bytes, data: bytes) -> dict[str, Any]:
    # Avoid quadratic matching of very long reports and huge inline image lines.
    before, after = raw.decode(), data.decode()
    limit = 100000
    if before == after:
        return dict(diff="", truncated=False)
    if max(len(before), len(after)) < 500000 and max(before.count("\n"), after.count("\n")) < 3000:
        lines = difflib.unified_diff(
            before.split("\n"),
            after.split("\n"),
            fromfile="current",
            tofile="proposed",
            lineterm="",
        )
        text = "\n".join(lines)
        if len(text) <= limit:
            return dict(diff=text, truncated=False)
    # Find the first change without scanning ten million characters in Python.
    lo, hi = 0, min(len(before), len(after))
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if before[:mid] == after[:mid]:
            lo = mid
        else:
            hi = mid - 1
    start = max(0, lo - 100)
    end = start + limit // 2
    return dict(
        diff=f"@@ {lo} @@\n-{before[start:end]}\n+{after[start:end]}",
        truncated=start > 0 or max(len(before), len(after)) > end,
    )


def edit(file: Path, body: dict[str, Any] | None) -> dict[str, Any]:
    raw = read(file)
    revision = digest(raw)
    versions = _history(file)
    can_undo = bool(versions and versions[0].after == revision)
    markdown = file.name.lower().endswith(MARKDOWN_EXTENSIONS)
    if body is None:
        result: dict[str, Any] = dict(
            revision=revision,
            canUndo=can_undo,
            history=[v.info() for v in versions[:_HISTORY_LIMIT]],
        )
        if markdown:
            result["markdown"] = raw.decode()
        else:
            source = Source(raw.decode())
            result.update(tree=source.tree(), styles=source.css())
        return result
    rev = body.get("revision")
    if not isinstance(rev, str) or not re.fullmatch("[0-9a-f]{64}", rev):
        raise ValueError
    if rev != revision:
        raise FileExistsError
    preview = body.get("preview", False)
    if type(preview) is not bool:
        raise ValueError
    keys = set(body) - {"path", "revision", "preview"}
    if body.get("undo") is True and keys == {"undo"}:
        if not can_undo:
            raise FileExistsError
        data = versions[0].load()
    elif keys == {"version"}:
        key = body["version"]
        target = next((v for v in versions if v.info()["id"] == key), None)
        if target is None:
            raise ValueError
        data = target.load()
    elif markdown:
        if keys != {"markdown"} or not isinstance(body["markdown"], str):
            raise ValueError
        raw.decode()  # Refuse lossy editing even on a direct POST.
        data = body["markdown"].encode()
    elif keys == {"opening"}:
        pair = body["opening"]
        if not isinstance(pair, list) or len(pair) != 2:
            raise ValueError
        return {"opening": Source(raw.decode()).opening(pair[0], pair[1])}
    elif keys and keys <= {"patches", "styles"}:
        source = Source(raw.decode())
        data = source.patch(body["patches"]) if "patches" in keys else raw
        if len(data) > LIMIT:
            raise OverflowError
        # Pre-existing unsupported links may stay on an unrelated edit.
        candidate = Source(data.decode())
        if candidate.unsafe and candidate.unsafe != source.unsafe:
            raise ValueError
        if "styles" in keys:
            # A simultaneous structure edit must not silently retarget a stylesheet.
            if candidate.css() != source.css():
                raise ValueError
            data = candidate.patch_styles(body["styles"])
    else:
        raise ValueError
    if len(data) > LIMIT:
        raise OverflowError
    if preview:
        return _diff(raw, data)
    if data == raw:
        return dict(revision=revision)
    new = digest(data)
    folder = _folder(file)
    folder.mkdir(mode=0o700, exist_ok=True)
    stamp = max(time.time_ns(), versions[0].stamp + 1 if versions else 0)
    snapshot = folder / f"{stamp}-{new}-{revision}"
    _atomic(snapshot, raw)
    try:
        _atomic(file, data, raw)
    except (OSError, OverflowError):
        snapshot.unlink(missing_ok=True)
        raise
    for expired in versions[_HISTORY_LIMIT - 1 :]:
        expired.path.unlink(missing_ok=True)
    return dict(revision=new)
