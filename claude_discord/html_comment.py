"""Validate the untrusted selections and messages sent by the HTML viewer."""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import unquote

from .console.surface import FILES_ROUTE
from .console.uploads import UPLOAD_KEY


class HtmlCommentError(ValueError):
    def __init__(self, problems: list[str]) -> None:
        self.problems = problems
        super().__init__(", ".join(problems))


def commentable_path(path: str) -> tuple[str, str, str] | None:
    """Parse a delivered file URL. The caller still checks the file with resolve_file."""
    if not isinstance(path, str) or not path.startswith(FILES_ROUTE + "/"):
        return None
    parts = path[len(FILES_ROUTE) + 1 :].split("/")
    if len(parts) != 3:
        return None
    key, token, raw = parts
    if key == UPLOAD_KEY or not re.fullmatch(r"[1-9][0-9]{0,19}", key) or int(key) >= 2**63:
        return None
    if not re.fullmatch(r"[0-9a-f]{32}", token) or "?" in raw or "#" in raw:
        return None
    try:
        name = unquote(raw, errors="strict")
    except UnicodeDecodeError:
        return None
    if re.search(r"[/\\\x00-\x1f]", name) or not name.lower().endswith((".html", ".htm")):
        return None
    return key, token, name


def parse_body(obj: object) -> str:
    body = obj.strip() if isinstance(obj, str) else ""
    if not 1 <= len(body) <= 10_000:
        raise HtmlCommentError(["body must contain 1 to 10000 characters"])
    return body


def parse_anchor(obj: object) -> dict[str, Any]:
    if not isinstance(obj, dict) or obj.get("kind") not in ("text", "element"):
        raise HtmlCommentError(["anchor kind must be text or element"])
    problems = []
    anchor = {"kind": obj["kind"]}

    def field(key: str, limit: int, *, required: bool = False) -> None:
        value = obj.get(key, "")
        if not isinstance(value, str) or len(value) > limit or (required and not value.strip()):
            minimum = 1 if required else 0
            problems.append(f"{key} must contain {minimum} to {limit} characters")
        else:
            anchor[key] = value

    if obj["kind"] == "text":
        field("exact", 1000, required=True)
        field("prefix", 64)
        field("suffix", 64)
        start = obj.get("start")
        if type(start) is not int or start < 0:
            problems.append("start must be a non-negative integer")
        anchor["start"] = start
    else:
        field("selector", 500, required=True)
        field("tag", 32, required=True)
        field("text", 200)
        box = obj.get("box")
        if (
            not isinstance(box, list)
            or len(box) != 4
            or not all(type(n) in (int, float) and 0 <= n <= 1 for n in box)
        ):
            problems.append("box must contain four numbers between 0 and 1")
        else:
            anchor["box"] = [float(n) for n in box]
    if problems:
        raise HtmlCommentError(problems)
    return anchor
