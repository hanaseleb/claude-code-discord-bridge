"""A scheduled task that keeps failing gets one card asking whether to pause it."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from claude_discord.database.decision_repo import DecisionRequestRepository
from claude_discord.database.models import init_db
from claude_discord.database.task_repo import TaskRepository
from claude_discord.decision_request import MAX_CONTEXT, MAX_EFFECT, MAX_LABEL, MAX_TITLE
from claude_discord.ext.task_health_offer import TaskHealthOffer, settle_answer
from claude_discord.task_health import (
    KEEP,
    STOP,
    TASK_HEALTH_ORIGIN,
    TaskHealthConfig,
    card_key,
    failure_streak,
    offer_spec,
    should_offer,
)
from tests.console_sessions import AUTH, WRITE
from tests.console_sessions import env as env
from tests.console_sessions import settle as _settle
from tests.console_sessions import start_conversation as _start

CONFIG = TaskHealthConfig()
DAY = 86400.0
TASK = {"id": 7, "name": "Digest", "prompt": "Summarise the inbox", "enabled": 1, "one_shot": 0}


def runs(*statuses: str) -> list[dict]:
    """Runs newest first, as the repository returns them."""
    return [
        {"status": s, "started_at": 1_800_000_000 - i * 3600, "error": f"boom {i}", "thread_id": 50}
        for i, s in enumerate(statuses)
    ]


# -- the rules ---------------------------------------------------------------------------


def offer(history, task=TASK, quiet_until=None, now=1e10, config=CONFIG) -> bool:
    return should_offer(task, history, quiet_until=quiet_until, now=now, config=config)


def test_two_failures_are_not_asked_about() -> None:
    assert not offer(runs("failed", "failed", "success"))


def test_three_failures_in_a_row_are() -> None:
    assert offer(runs("failed", "failed", "failed"))


def test_a_success_between_failures_ends_the_streak() -> None:
    assert not offer(runs("failed", "failed", "success", "failed", "failed"))
    assert not offer(runs("waiting", "failed", "failed", "failed"))


def test_restarts_cancels_and_a_run_in_flight_are_skipped() -> None:
    history = runs("running", "failed", "interrupted", "failed", "cancelled", "failed")
    assert len(failure_streak(history)) == 3
    assert offer(history)


def test_paused_and_one_time_tasks_are_never_asked_about() -> None:
    history = runs("failed", "failed", "failed")
    assert not offer(history, task={**TASK, "enabled": 0})
    assert not offer(history, task={**TASK, "one_shot": 1})


def test_not_during_the_quiet_time() -> None:
    history = runs("failed", "failed", "failed")
    assert not offer(history, quiet_until=100.0, now=99.0)
    assert offer(history, quiet_until=100.0, now=100.0)


def test_the_threshold_comes_from_the_environment() -> None:
    config = TaskHealthConfig.from_env(
        {"CCDB_TASK_HEALTH_FAILURES": "5", "CCDB_TASK_HEALTH_QUIET_DAYS": "3"}
    )
    assert (config.failures, config.quiet_seconds) == (5, 3 * 86400)
    assert not offer(runs(*["failed"] * 4), config=config)
    assert offer(runs(*["failed"] * 5), config=config)
    off = TaskHealthConfig.from_env({"CCDB_TASK_HEALTH_FAILURES": "0"})
    assert not off.enabled and not offer(runs(*["failed"] * 9), config=off)
    assert TaskHealthConfig.from_env({"CCDB_TASK_HEALTH_FAILURES": "x"}).failures == 3


def test_the_card_says_what_the_task_is_and_how_it_failed() -> None:
    history = runs("failed", "failed", "failed")
    spec = offer_spec(TASK, history, CONFIG)
    assert spec.key == card_key(7) and spec.kind == "waiting"
    assert "Digest" in spec.title and "3" in spec.title
    assert [o.label for o in spec.options] == ["止める", "このまま続ける"]
    assert spec.options[STOP].recommended
    assert "14日間" in spec.options[KEEP].effect
    materials = spec.detail["materials"]
    assert "Summarise the inbox" in materials
    assert all(f"boom {i}" in materials for i in range(3))
    assert "/#focus/t50" in materials
    for lang in ("ja", "en"):
        s = offer_spec({**TASK, "name": "N" * 200}, history, TaskHealthConfig(lang=lang))
        assert len(s.title) <= MAX_TITLE and len(s.context) <= MAX_CONTEXT
        assert all(len(o.label) <= MAX_LABEL and len(o.effect) <= MAX_EFFECT for o in s.options)


# -- the check and the answer, on real stores ---------------------------------------------


@pytest.fixture
async def stores(tmp_path):
    path = str(tmp_path / "sessions.db")
    await init_db(path)
    tasks = TaskRepository(str(tmp_path / "tasks.db"))
    await tasks.init_db()
    return tasks, DecisionRequestRepository(path)


async def fail(tasks, task_id: int, times: int) -> None:
    task = await tasks.get(task_id)
    for _ in range(times):
        run = await tasks.runs.start(task, "schedule")
        await tasks.runs.finish(run, "failed", error="backend exited 1")


def host(tasks, decisions, thread: int | None = 900):
    async def surface():
        return None if thread is None else SimpleNamespace(thread_key=thread)

    return SimpleNamespace(task_repo=tasks, decision_repo=decisions, notifications_surface=surface)


async def make(tasks, **fields) -> int:
    return await tasks.create(
        **{"name": "Digest", "prompt": "go", "interval_seconds": 3600, "channel_id": 1, **fields}
    )


async def test_three_failures_make_one_card_and_no_duplicate(stores) -> None:
    tasks, decisions = stores
    task_id = await make(tasks)
    offer = TaskHealthOffer(host(tasks, decisions), CONFIG)
    await fail(tasks, task_id, 2)
    assert await offer.check(now=1000.0) == 0
    await fail(tasks, task_id, 1)
    assert await offer.check(now=1000.0) == 1
    assert await offer.check(now=1001.0) == 0
    [card] = await decisions.list_open()
    assert (card.thread_id, card.key, card.origin) == (900, card_key(task_id), TASK_HEALTH_ORIGIN)
    # After the quiet time an open card is left alone, not replaced.
    assert await offer.check(now=1000.0 + 15 * DAY) == 0
    assert [c.id for c in await decisions.list_open()] == [card.id]


async def test_a_dismissed_card_comes_back_only_after_the_quiet_time(stores) -> None:
    tasks, decisions = stores
    task_id = await make(tasks)
    offer = TaskHealthOffer(host(tasks, decisions), CONFIG)
    await fail(tasks, task_id, 3)
    await offer.check(now=1000.0)
    await decisions.close(900, reason="dismissed")
    assert await offer.check(now=1000.0 + 13 * DAY) == 0
    assert await offer.check(now=1000.0 + 14 * DAY) == 1


async def test_keep_running_is_not_asked_again_for_a_while(stores) -> None:
    tasks, decisions = stores
    task_id = await make(tasks)
    offer = TaskHealthOffer(host(tasks, decisions), CONFIG)
    await fail(tasks, task_id, 3)
    await offer.check(now=1000.0)
    [card] = await decisions.list_open()
    done = await settle_answer(card, (KEEP,), tasks, quiet_seconds=int(14 * DAY), now=5 * DAY)
    assert done == "kept"
    await decisions.close(900, reason="answered")
    await fail(tasks, task_id, 5)
    assert await offer.check(now=18 * DAY) == 0
    assert await offer.check(now=19 * DAY) == 1
    assert (await tasks.get(task_id))["enabled"]


async def test_only_a_tap_on_pause_turns_the_task_off(stores) -> None:
    tasks, decisions = stores
    task_id = await make(tasks)
    await fail(tasks, task_id, 3)
    await TaskHealthOffer(host(tasks, decisions), CONFIG).check(now=1000.0)
    [card] = await decisions.list_open()
    assert await settle_answer(card, (), tasks) == "ignored"
    assert await settle_answer(card, (STOP, KEEP), tasks) == "ignored"
    assert await settle_answer(card, (KEEP,), tasks) == "kept"
    assert (await tasks.get(task_id))["enabled"]
    assert await settle_answer(card, (STOP,), tasks) == "stopped"
    assert not (await tasks.get(task_id))["enabled"]
    await tasks.delete(task_id)
    assert await settle_answer(card, (STOP,), tasks) == "gone"


async def test_a_card_closes_when_the_task_recovers_or_is_paused(stores) -> None:
    tasks, decisions = stores
    offer = TaskHealthOffer(host(tasks, decisions), CONFIG)
    healed, paused = await make(tasks), await make(tasks, name="Other")
    await fail(tasks, healed, 3)
    await fail(tasks, paused, 3)
    assert await offer.check(now=1000.0) == 2
    run = await tasks.runs.start(await tasks.get(healed), "schedule")
    await tasks.runs.finish(run, "success")
    await tasks.set_enabled(paused, enabled=False)
    await offer.check(now=1001.0)
    assert await decisions.list_open() == []


async def test_an_anonymized_task_keeps_its_prompt_and_errors_off_the_card(
    stores, monkeypatch
) -> None:
    from claude_discord import anonymize_policy

    class Policy:
        async def task_on(self, name: str) -> bool:
            return name == "Secret"

    monkeypatch.setattr(anonymize_policy, "current", lambda: Policy())
    tasks, decisions = stores
    task_id = await make(tasks, name="Secret", prompt="Call ACME Corp about the deal")
    await fail(tasks, task_id, 3)
    await TaskHealthOffer(host(tasks, decisions), CONFIG).check(now=1.0)
    [card] = await decisions.list_open()
    assert "ACME" not in card.detail["materials"]
    assert "backend exited" not in card.detail["materials"]
    assert "匿名化" in card.detail["materials"]


async def test_nothing_is_carded_without_a_notifications_conversation(stores) -> None:
    tasks, decisions = stores
    task_id = await make(tasks)
    await fail(tasks, task_id, 3)
    assert await TaskHealthOffer(host(tasks, decisions, None), CONFIG).check(now=1.0) == 0
    assert await decisions.list_open() == []


# -- answering in the Console ---------------------------------------------------------------


@pytest.fixture
async def console_stores(env, tmp_path):
    decisions = DecisionRequestRepository(str(tmp_path / "sessions.db"))
    tasks = TaskRepository(str(tmp_path / "tasks.db"))
    await tasks.init_db()
    env.console.api.decision_repo = decisions
    env.console.api.task_repo = tasks
    return tasks, decisions


async def _carded(env, tasks, decisions):
    item_id = await _start(env)
    thread = int(item_id[1:])
    await _settle(env.host)
    task_id = await make(tasks)
    await fail(tasks, task_id, 3)
    await TaskHealthOffer(host(tasks, decisions, thread), CONFIG).check(now=1000.0)
    [card] = await decisions.list_open()
    return item_id, task_id, card


async def test_a_tap_on_pause_in_the_console_pauses_the_task_without_a_turn(
    env, console_stores
) -> None:
    tasks, decisions = console_stores
    item_id, task_id, card = await _carded(env, tasks, decisions)
    turns = len(env.runs)
    response = await env.client.post(
        f"/console/api/items/{item_id}/reply",
        json={"text": "止める", "request_id": card.id, "choice": {"options": [STOP]}},
        headers=WRITE,
    )
    await _settle(env.host)
    assert response.status == 200
    assert (await response.json())["task"] == "stopped"
    assert not (await tasks.get(task_id))["enabled"]
    assert await decisions.list_open() == []
    assert len(env.runs) == turns


async def test_a_typed_reply_is_refused_and_the_card_stays(env, console_stores) -> None:
    tasks, decisions = console_stores
    item_id, task_id, card = await _carded(env, tasks, decisions)
    turns = len(env.runs)
    response = await env.client.post(
        f"/console/api/items/{item_id}/reply",
        json={"text": "止めて", "request_id": card.id},
        headers=WRITE,
    )
    await _settle(env.host)
    assert response.status == 409
    assert "ボタン" in (await response.json())["error"]
    assert (await tasks.get(task_id))["enabled"]
    assert [c.id for c in await decisions.list_open()] == [card.id]
    assert len(env.runs) == turns


async def test_the_card_is_on_the_home_screen(env, console_stores) -> None:
    tasks, decisions = console_stores
    _, _, card = await _carded(env, tasks, decisions)
    board = await (await env.client.get("/console/api/board", headers=AUTH)).json()
    decide = board["secretary"]["decide"]
    assert [c["request_id"] for c in decide] == [card.id]
    assert decide[0]["origin"] == TASK_HEALTH_ORIGIN
