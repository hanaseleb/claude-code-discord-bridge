"""Track comment deliveries without parsing user text or exposing runner prompts."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from weakref import WeakValueDictionary

#: The draft is shown as a tail, like the Console's live view; the reply replaces it.
MAX_DRAFT_CHARS = 4000


@dataclass
class Delivery:
    thread: int
    comment: str
    running: bool = False
    #: Whether the agent's text belongs to this comment: from the turn it started, or from the
    #: moment the agent read it mid-turn, until the agent reads any other message.
    streaming: bool = False
    said: str = ""
    draft: str = ""


# The Console and Discord both spawn the actual delivery as an asyncio task.
# That task inherits the context, keeping a queued entry alive until it exits.
# A live turn also holds its accepted messages (including mid-turn injections).
_current: ContextVar[Delivery | None] = ContextVar("html_delivery", default=None)
_pending: WeakValueDictionary[str, Delivery] = WeakValueDictionary()


@contextmanager
def delivering(thread: int, comment: str) -> Iterator[None]:
    item = Delivery(thread, comment)
    _pending[comment] = item
    token = _current.set(item)
    try:
        yield
    finally:
        _current.reset(token)


def accepted(thread: int, messages: list[Delivery], *, read: bool = True) -> None:
    """*read*: the turn starts with this message; False when it waits in a running turn."""
    item = _current.get()
    if item and item.thread == thread and _pending.get(item.comment) is item and not item.running:
        item.running = True
        item.streaming = item.streaming or read
        messages.append(item)


def read(thread: int, text: str) -> None:
    """The agent read a message mid-turn; only a comment's own message keeps its draft going."""
    for item in list(_pending.values()):
        if item.thread == thread:
            mine = f"/api/html-comments/{item.comment}/replies" in text
            if mine and not item.streaming:
                item.said = item.draft = ""
            item.streaming = mine


def stream(thread: int, text: str, *, complete: bool = False) -> None:
    """The agent's text so far in its current block; *complete* when the block ended."""
    for item in list(_pending.values()):
        if item.thread == thread and item.streaming:
            item.draft = item.said + text
            if complete:
                item.said = item.draft + "\n\n"


def draft(comment: str) -> str:
    item = _pending.get(comment)
    return item.draft[-MAX_DRAFT_CHARS:].strip() if item else ""


def ended(messages: list[Delivery]) -> None:
    for item in messages:
        if _pending.get(item.comment) is item:
            finish(item.comment)
    messages.clear()


def finish(comment: str) -> None:
    _pending.pop(comment, None)


def states(thread: int) -> dict[str, str]:
    items = [item for item in _pending.values() if item.thread == thread]
    # Only the first unanswered message accepted by a live turn is highlighted.
    # Waiting for the global slot or conversation lock is not processing.
    items.sort(key=lambda item: not item.running)
    result = {}
    next_index = 1 if items and items[0].running else 0
    for i, item in enumerate(items):
        if i == 0 and item.running:
            result[item.comment] = "thinking"
        elif i == next_index:
            result[item.comment] = "next"
        else:
            result[item.comment] = "queued"
    return result
