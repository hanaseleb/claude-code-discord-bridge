"""Track comment deliveries without parsing user text or exposing runner prompts."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from weakref import WeakValueDictionary


@dataclass
class Delivery:
    thread: int
    comment: str
    running: bool = False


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


def accepted(thread: int, messages: list[Delivery]) -> None:
    item = _current.get()
    if item and item.thread == thread and _pending.get(item.comment) is item and not item.running:
        item.running = True
        messages.append(item)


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
