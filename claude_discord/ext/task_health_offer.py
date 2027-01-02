"""Ask whether to pause a scheduled task that keeps failing, and do what the answer says.

The rules are in :mod:`claude_discord.task_health`. The card goes to the standing
Notifications conversation, beside the relay's other notices: answering it in the failing
task's own conversation would start a turn there, on the backend that keeps failing.
"""

from __future__ import annotations

import asyncio
import logging
import time
from typing import TYPE_CHECKING, Any, Protocol

from .. import anonymize_policy
from ..background import BackgroundWorker, repeat
from ..task_health import (
    KEEP,
    RUNS_READ,
    STOP,
    TASK_HEALTH_ORIGIN,
    TaskHealthConfig,
    card_key,
    failure_streak,
    offer_spec,
    should_offer,
)

if TYPE_CHECKING:
    from claude_code_core.frontend import ConversationSurface

    from ..database.decision_repo import DecisionRequest, DecisionRequestRepository
    from ..database.task_repo import TaskRepository

logger = logging.getLogger(__name__)


class TaskHealthHost(Protocol):
    """What the offer needs from the API server; :class:`ApiServer` provides it."""

    task_repo: TaskRepository | None
    decision_repo: DecisionRequestRepository | None

    async def notifications_surface(self) -> ConversationSurface | None: ...


class TaskHealthOffer(BackgroundWorker):
    def __init__(self, host: TaskHealthHost, config: TaskHealthConfig | None = None) -> None:
        self.host = host
        self.config = config or TaskHealthConfig.from_env()

    def start(self) -> None:
        if self._task is None and self.config.enabled:
            self._task = asyncio.create_task(self._loop())

    async def _loop(self) -> None:
        await repeat(
            self.check,
            lambda: self.config.check_seconds,
            logger,
            "task health: check failed",
        )

    async def check(self, now: float | None = None) -> int:
        """One pass: card every failing task not asked about lately. Returns cards made."""
        tasks, decisions = self.host.task_repo, self.host.decision_repo
        if not self.config.enabled or tasks is None or decisions is None:
            return 0
        now = time.time() if now is None else now
        quiet = await tasks.runs.quiet_until()
        open_cards = {
            card.key: card
            for card in await decisions.list_open()
            if card.origin == TASK_HEALTH_ORIGIN
        }
        surface: ConversationSurface | None = None
        made = 0
        for task in await tasks.get_all():
            runs = await tasks.runs.recent(limit=RUNS_READ, task_id=task["id"])
            stale = open_cards.get(card_key(task["id"]))
            if not task["enabled"] or task["one_shot"] or not failure_streak(runs):
                # Paused, or no longer failing: a card still open would ask about nothing.
                if stale is not None:
                    await decisions.close(stale.thread_id, reason="resolved", request_id=stale.id)
                continue
            if not should_offer(
                task, runs, quiet_until=quiet.get(task["id"]), now=now, config=self.config
            ):
                continue
            if surface is None:
                surface = await self.host.notifications_surface()
                if surface is None:
                    return made
            thread = int(surface.thread_key)
            # Quiet first: a card that cannot be stored must not be retried every pass.
            await tasks.runs.set_quiet_until(task["id"], now + self.config.quiet_seconds)
            if stale is not None:
                continue
            policy = anonymize_policy.current()
            private = policy is not None and await policy.task_on(task["name"])
            spec = offer_spec(task, failure_streak(runs), self.config, private=private)
            stored = await decisions.put(
                thread, spec, origin=TASK_HEALTH_ORIGIN, source_thread_id=thread
            )
            logger.info("task health: task %d (%s) is card %d", task["id"], task["name"], stored.id)
            made += 1
        return made


async def settle_answer(
    card: DecisionRequest,
    options: tuple[int, ...],
    tasks: TaskRepository | None,
    *,
    quiet_seconds: int | None = None,
    now: float | None = None,
) -> str:
    """Do what the person tapped on a task-health *card*; what was done.

    Only a tap on "Pause" turns the task off; "Keep running" starts the quiet time again.
    """
    task_id = _task_id(card.key)
    if tasks is None or task_id is None:
        return "ignored"
    if options == (STOP,):
        return "stopped" if await tasks.set_enabled(task_id, enabled=False) else "gone"
    if options != (KEEP,):
        return "ignored"
    if quiet_seconds is None:
        quiet_seconds = TaskHealthConfig.from_env().quiet_seconds
    now = time.time() if now is None else now
    await tasks.runs.set_quiet_until(task_id, now + quiet_seconds)
    return "kept"


def _task_id(key: str) -> int | None:
    prefix, _, ident = key.rpartition(":")
    return int(ident) if prefix and ident.isdigit() else None


def answered_options(raw_choice: Any, card: dict[str, Any]) -> tuple[int, ...] | None:
    """The options tapped on *card*, or None for a reply without a choice."""
    from ..decision_answer import read_choice

    choice = read_choice(raw_choice, card)
    return choice.options if choice is not None else None


def needs_tap_message() -> str:
    """Why a typed reply to the card was refused, in the card's language."""
    if TaskHealthConfig.from_env().lang == "en":
        return "Tap one of the card's buttons: a typed reply does not change the task"
    return "カードのボタンで選んでください（文字の返信ではタスクは変わりません）"
