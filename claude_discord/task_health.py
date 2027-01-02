"""Offer to pause a scheduled task that keeps failing: the pure rules.

A recurring task whose runs fail again and again costs a turn each time and leaves a red line
in the results nobody acts on. The relay does not pause it by itself: it asks the person once,
on a card in the Notifications conversation, and does what the answer says. "Pause" turns the
task off (it can be turned back on); "Keep running" keeps it and stops asking about that task
for a while. A card left unanswered or dismissed is not asked again during that time either.

Only ``failed`` counts as a failure. ``interrupted`` (a relay restart) and ``cancelled`` (a
person stopped it) say nothing about the task and are skipped; any other ending (``success``,
``waiting``) ends the streak. Runs a person started count like scheduled ones.

This module holds the parts that need no I/O; :mod:`.ext.task_health_offer` does the rest.
"""

from __future__ import annotations

import os
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from .database.task_run_repo import STATUS_CANCELLED, STATUS_FAILED, STATUS_INTERRUPTED
from .decision_request import DecisionRequestSpec, Option

#: ``origin`` of the cards. Answering one acts on the task and starts no turn.
TASK_HEALTH_ORIGIN = "task_health"
#: Option order on the card; the answer is read by index.
STOP, KEEP = 0, 1

DEFAULT_FAILURES = 3
DEFAULT_QUIET_DAYS = 14
DEFAULT_CHECK_SECONDS = 600
#: How many recent runs are read to find a streak: room for skipped runs between failures.
RUNS_READ = 50

_SKIPPED = frozenset({STATUS_INTERRUPTED, STATUS_CANCELLED})
_TITLE_MAX = 80
_CONTEXT_MAX = 140
_PROMPT_MAX = 600
_ERROR_MAX = 200


@dataclass(frozen=True)
class TaskHealthConfig:
    #: Failures in a row that make a card; 0 turns the offer off.
    failures: int = DEFAULT_FAILURES
    #: How long the relay does not ask again about a task after asking.
    quiet_seconds: int = DEFAULT_QUIET_DAYS * 86400
    check_seconds: int = DEFAULT_CHECK_SECONDS
    lang: str = "ja"

    @property
    def enabled(self) -> bool:
        return self.failures > 0

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> TaskHealthConfig:
        """Read ``CCDB_TASK_HEALTH_*``; a value that does not parse keeps the default."""
        env = os.environ if env is None else env
        return cls(
            failures=_int(env.get("CCDB_TASK_HEALTH_FAILURES"), DEFAULT_FAILURES, 0),
            quiet_seconds=_int(env.get("CCDB_TASK_HEALTH_QUIET_DAYS"), DEFAULT_QUIET_DAYS, 1)
            * 86400,
            check_seconds=_int(
                env.get("CCDB_TASK_HEALTH_CHECK_SECONDS"), DEFAULT_CHECK_SECONDS, 60
            ),
            lang="en" if (env.get("CCDB_NOTIFY_LANG") or "ja").strip() == "en" else "ja",
        )


def _int(raw: str | None, default: int, low: int) -> int:
    try:
        value = int(raw) if raw is not None and raw.strip() else default
    except ValueError:
        return default
    return value if value >= low else default


def card_key(task_id: int) -> str:
    return f"task-health:{task_id}"


def failure_streak(runs: Iterable[Mapping[str, Any]]) -> list[Mapping[str, Any]]:
    """The failed runs in a row, newest first; *runs* are newest first.

    A run still going is skipped like a restart's: it has not ended the streak yet.
    """
    streak: list[Mapping[str, Any]] = []
    for run in runs:
        status = run.get("status")
        if status in _SKIPPED or status == "running":
            continue
        if status != STATUS_FAILED:
            break
        streak.append(run)
    return streak


def should_offer(
    task: Mapping[str, Any],
    runs: Sequence[Mapping[str, Any]],
    *,
    quiet_until: float | None,
    now: float,
    config: TaskHealthConfig,
) -> bool:
    """Whether to ask about *task* now. Only enabled recurring tasks are asked about."""
    if not config.enabled or not task.get("enabled") or task.get("one_shot"):
        return False
    if quiet_until is not None and now < quiet_until:
        return False
    return len(failure_streak(runs)) >= config.failures


def offer_spec(
    task: Mapping[str, Any],
    streak: Sequence[Mapping[str, Any]],
    config: TaskHealthConfig,
    *,
    private: bool = False,
) -> DecisionRequestSpec:
    """The card about *task*, whose failed runs (newest first) are *streak*.

    *private*: the task's conversations are anonymized, so its prompt and error text stay out
    of the card, which lives in a conversation that is not.
    """
    t = _LABELS[config.lang]
    name = str(task.get("name") or task.get("id"))
    count = len(streak)
    quiet_days = max(1, config.quiet_seconds // 86400)
    last_thread = next((r.get("thread_id") for r in streak if r.get("thread_id")), None)
    lines = [
        t["task"].format(name=name, id=task.get("id")),
        "",
        t["prompt"],
        t["private"] if private else _clip(str(task.get("prompt") or ""), _PROMPT_MAX) or "-",
        "",
        t["runs"].format(n=count),
    ]
    for run in streak:
        when = _when(run.get("started_at"))
        error = t["private"] if private else _clip(str(run.get("error") or ""), _ERROR_MAX)
        error = error or t["no_error"]
        lines.append(f"- {when}: {error}")
    if last_thread:
        lines += ["", t["last_thread"].format(thread=last_thread)]
    return DecisionRequestSpec(
        kind="waiting",
        key=card_key(int(task["id"])),
        title=_clip(t["title"].format(name=name, n=count), _TITLE_MAX),
        context=_clip(t["context"].format(n=count), _CONTEXT_MAX),
        options=(
            Option(label=t["stop"], effect=t["stop_effect"], recommended=True),
            Option(label=t["keep"], effect=t["keep_effect"].format(days=quiet_days)),
        ),
        deadline=t["deadline"],
        detail={
            "about": t["about"],
            "now": t["now"].format(n=count),
            "ask": t["ask"],
            "choices": t["choices"].format(days=quiet_days),
            "recommendation": t["recommendation"],
            "materials": "\n".join(lines),
            "deadline": t["deadline_detail"].format(days=quiet_days),
        },
    )


def _clip(text: str, limit: int) -> str:
    clean = " ".join(text.split())
    return clean if len(clean) <= limit else clean[: limit - 1] + "…"


def _when(value: Any) -> str:
    try:
        return datetime.fromtimestamp(float(value)).strftime("%Y-%m-%d %H:%M")
    except (TypeError, ValueError, OverflowError, OSError):
        return "?"


_LABELS: dict[str, dict[str, str]] = {
    "ja": {
        "title": "定期タスク「{name}」が{n}回続けて失敗。止めますか",
        "context": "直近{n}回の実行がすべて失敗しました。止めても、あとで再開できます。",
        "stop": "止める",
        "stop_effect": "このタスクを停止する（自動実行しない）。予定一覧からいつでも再開できる",
        "keep": "このまま続ける",
        "keep_effect": "何も変えずに続ける。{days}日間はこのタスクについて聞かない",
        "deadline": "急ぎではない（答えるまで今のまま続く）",
        "about": "リレーが、続けて失敗している定期タスクを見つけました。",
        "now": "直近{n}回の実行がすべて失敗したので、止めるかどうかを聞いています。",
        "ask": "このタスクを止めるか、このまま続けるかを選んでください。",
        "choices": (
            "止める: タスクを停止します（消しません。予定一覧から再開できます）。"
            "このまま続ける: 何も変えず、{days}日間は同じタスクについて聞きません。"
        ),
        "recommendation": (
            "原因を直すまでは止めておくのがおすすめです。失敗のたびに実行の枠を使います。"
        ),
        "deadline_detail": (
            "答えなくてもタスクは今のまま動き続けます。閉じた場合も{days}日間は聞きません。"
        ),
        "task": "タスク: {name}（id {id}）",
        "prompt": "何をするタスクか（指示の冒頭）:",
        "runs": "失敗した実行（新しい順、{n}回）:",
        "no_error": "理由の記録なし",
        "private": "（匿名化の対象なので省略。会話を開いて確認してください）",
        "last_thread": "最後に失敗した実行の会話: [開く](/#focus/t{thread})",
    },
    "en": {
        "title": "Scheduled task “{name}” failed {n} times in a row. Pause it?",
        "context": "Its last {n} runs all failed. A paused task can be resumed later.",
        "stop": "Pause",
        "stop_effect": "Turns the task off (no automatic runs); resume it any time from Schedules",
        "keep": "Keep running",
        "keep_effect": "Changes nothing; no question about this task for {days} days",
        "deadline": "Not urgent (the task keeps running until you answer)",
        "about": "The relay found a scheduled task that keeps failing.",
        "now": "Its last {n} runs all failed, so the relay asks whether to pause it.",
        "ask": "Pause the task, or keep it running.",
        "choices": (
            "Pause: turns the task off (it is not deleted; resume it from Schedules). "
            "Keep running: changes nothing and does not ask about it for {days} days."
        ),
        "recommendation": "Pause it until the cause is fixed: every failed run uses a run slot.",
        "deadline_detail": (
            "Without an answer the task keeps running. A dismissed card is not asked "
            "again for {days} days either."
        ),
        "task": "Task: {name} (id {id})",
        "prompt": "What it does (start of its prompt):",
        "runs": "Failed runs (newest first, {n}):",
        "no_error": "no reason recorded",
        "private": "(left out: this task is anonymized; open its conversation)",
        "last_thread": "Conversation of the latest failed run: [open](/#focus/t{thread})",
    },
}
