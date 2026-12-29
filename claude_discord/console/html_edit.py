"""Edit explicit source elements, never serialize the live review DOM."""

from __future__ import annotations

import hashlib
import re
import tempfile
from array import array
from dataclasses import dataclass
from html.parser import HTMLParser
from pathlib import Path
from typing import Any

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


class Source(HTMLParser):
    def __init__(self, html: str):
        super().__init__(convert_charrefs=False)
        self.html = html
        self.lines = array("I", [0])
        self.lines.extend(m.end() for m in re.finditer("\n", html))
        self.stack: list[Span] = []
        self.spans: list[Span] = []
        try:
            self.feed(html)
            self.close()
        except AssertionError as exc:
            raise ValueError("Invalid markup") from exc
        self.spans = [s for s in self.spans if s.end]

    def _offset(self) -> int:
        line, col = self.getpos()
        return self.lines[line - 1] + col

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self._open(tag, tag in _VOID, attrs)

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self._open(tag, True, attrs)

    def _open(self, tag: str, closed: bool, attrs: list[tuple[str, str | None]]) -> None:
        if any(k == "data-hc-id" for k, _ in attrs):
            raise ValueError("Reserved editor attribute")
        start = self._offset()
        inner = start + len(self.get_starttag_text() or "")
        span = Span(start, inner, inner, inner if closed else 0, tag)
        if len(self.stack) > 180 or len(self.spans) >= 100000:
            raise ValueError("Document too complex")
        if tag not in _SKIP and not any(s.tag in _OPAQUE for s in self.stack):
            self.spans.append(span)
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
        for i, span in enumerate(self.spans):
            pos = span.start + 1 + len(span.tag)
            chunks.extend((self.html[cursor:pos], f' data-hc-id="{i}"'))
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

    def patch(self, patches: Any) -> bytes:
        if not isinstance(patches, list) or not 0 < len(patches) <= len(self.spans):
            raise ValueError
        cursor = 0
        chunks = []
        for pair in patches:
            if not isinstance(pair, list) or len(pair) != 2:
                raise ValueError
            i, value = pair
            if (
                type(i) is not int
                or not 0 <= i < len(self.spans)
                or not isinstance(value, str)
                or "\0" in value
            ):
                raise ValueError
            s = self.spans[i]
            if s.start < cursor:
                raise ValueError
            chunks.extend((self.html[cursor : s.start], value))
            cursor = s.end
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


def edit(file: Path, body: dict[str, Any] | None) -> dict[str, Any]:
    raw = read(file)
    revision = digest(raw)
    backup = _backup(file)
    if body is None:
        available = False
        if backup.is_file() and not backup.is_symlink():
            with backup.open("rb") as stream:
                available = stream.read(64) == revision.encode()
        return dict(revision=revision, tree=Source(raw.decode()).tree(), canUndo=available)
    rev = body.get("revision")
    if not isinstance(rev, str) or not re.fullmatch("[0-9a-f]{64}", rev):
        raise ValueError
    if rev != revision:
        raise FileExistsError
    if body.get("undo") is True and set(body) == {"path", "revision", "undo"}:
        if not backup.is_file() or backup.is_symlink():
            raise FileExistsError
        with backup.open("rb") as stream:
            if stream.read(64) != revision.encode():
                raise FileExistsError
            data = stream.read(LIMIT + 1)
    elif set(body) == {"path", "revision", "patches"}:
        data = Source(raw.decode()).patch(body["patches"])
    else:
        raise ValueError
    if len(data) > LIMIT:
        raise OverflowError
    if data == raw:
        return dict(revision=revision)
    new = digest(data)
    if not body.get("undo"):
        Source(data.decode())
        _atomic(backup, new.encode() + raw)
    _atomic(file, data, raw)
    return dict(revision=new)
