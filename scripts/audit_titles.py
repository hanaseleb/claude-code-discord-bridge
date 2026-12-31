"""Audit overlays. Only the explicit opening modes read first messages."""

import argparse
import hashlib
import json
import re
import sqlite3
from pathlib import Path

from claude_discord import title_state

MODES = ("dry-run", "apply", "restore", "opening-dry-run", "opening-apply", "opening-restore")


def opening(db: sqlite3.Connection, tables: set[str], apply: bool, expected: str | None) -> dict:
    """Opt-in exception for legacy captures. Never use a prefix of the overlay as evidence."""
    known = (
        {r[0] for r in db.execute("SELECT item FROM conversation_titles")}
        if "conversation_titles" in tables
        else set()
    )
    rows = db.execute("""
        SELECT w.id,w.thread_id,w.title,c.name,f.frontend,f.external_id,m.is_bot,m.content
        FROM work_items w
        LEFT JOIN console_conversations c ON c.thread_key=w.thread_id
        LEFT JOIN frontend_threads f ON f.thread_key=w.thread_id
        LEFT JOIN console_messages m ON m.id=(
            SELECT min(id) FROM console_messages WHERE thread_key=w.thread_id
        )
        WHERE w.thread_id IS NOT NULL AND w.title<>'' ORDER BY w.id
    """)
    reasons = dict(other=0, known=0, missing=0, different=0)
    candidates = []
    for item, key, title, name, frontend, external, bot, text in rows:
        if (
            frontend != "console"
            or not re.fullmatch(r"c[0-9a-f]{12}", external or "")
            or item != f"t{key}"
        ):
            reasons["other"] += 1
        elif item in known:
            reasons["known"] += 1
        elif bot or not text or not name or not title_state.body(name):
            reasons["missing"] += 1
        else:
            # _start_locked puts the capture label (already limited by its client)
            # on the first line of the persisted opening. Never truncate again.
            captured = text.partition("\n")[0]
            label = title_state.body(title)
            if not label or label != title_state.body(captured):
                reasons["different"] += 1
                continue
            candidates.append((item, title, title_state.body(name)))
    digest = hashlib.sha256(json.dumps(candidates).encode()).hexdigest()
    if expected and digest != expected:
        raise ValueError("Candidate set changed. Run opening-dry-run again before applying.")
    if apply and candidates:
        db.execute("CREATE TABLE IF NOT EXISTS title_backup(item TEXT PRIMARY KEY,title TEXT)")
        if "opening" not in {r[1] for r in db.execute("PRAGMA table_info(title_backup)")}:
            db.execute("ALTER TABLE title_backup ADD COLUMN opening INTEGER DEFAULT 0")
        for item, title, current in candidates:
            db.execute(
                "INSERT INTO title_backup(item,title,opening) VALUES (?,?,1)"
                " ON CONFLICT(item) DO UPDATE SET opening=1"
                " WHERE title_backup.title=excluded.title AND title_backup.opening=0",
                (item, title),
            )
            if db.execute("SELECT changes()").fetchone()[0] != 1:
                raise ValueError("Conflicting backup. No changes committed.")
            db.execute(
                "INSERT INTO conversation_titles(item,source,original,expected)"
                " VALUES (?,'console',?,?)",
                (item, title, current),
            )
            db.execute("UPDATE work_items SET title=NULL WHERE id=?", (item,))
    return dict(
        total=len(candidates) + sum(reasons.values()),
        eligible=len(candidates),
        protected=sum(reasons.values()),
        **reasons,
        digest=digest,
        changed=len(candidates) if apply else 0,
    )


def restore_opening(db: sqlite3.Connection) -> int:
    if "opening" not in {r[1] for r in db.execute("PRAGMA table_info(title_backup)")}:
        return 0
    # Restrict undo to this migration. Preserve later edits, including explicit clears.
    rows = db.execute(
        "SELECT b.item,b.title FROM title_backup b"
        " JOIN conversation_titles t ON t.item=b.item"
        " JOIN work_items w ON w.id=b.item"
        " WHERE b.opening=1 AND t.source='console' AND t.original=b.title"
        " AND w.title IS NULL"
    ).fetchall()
    for item, title in rows:
        db.execute("UPDATE work_items SET title=? WHERE id=?", (title, item))
        db.execute("DELETE FROM conversation_titles WHERE item=?", (item,))
        db.execute("UPDATE title_backup SET opening=0 WHERE item=?", (item,))
    return len(rows)


def audit(path: Path, mode: str = "dry-run", expected: str | None = None) -> dict:
    if mode not in MODES:
        raise ValueError("unknown mode")
    if mode.startswith("opening-") or mode == "restore":
        return migrate(path, mode, expected)
    return legacy(path, mode)


def migrate(path: Path, mode: str, expected: str | None) -> dict:
    readonly = mode == "opening-dry-run"
    uri = path.resolve().as_uri() + ("?mode=ro" if readonly else "?mode=rw")
    with sqlite3.connect(uri, uri=True) as db:
        if mode == "opening-apply":
            db.executescript("BEGIN IMMEDIATE;" + title_state.SCHEMA)
        else:
            db.execute("BEGIN" if readonly else "BEGIN IMMEDIATE")
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if mode in ("opening-dry-run", "opening-apply"):
            return opening(db, tables, mode == "opening-apply", expected)
        restored = restore_opening(db)
        if mode == "restore" and {"conversation_titles", "title_backup"} <= tables:
            restored += db.execute(
                "UPDATE work_items SET title=(SELECT title FROM title_backup WHERE item=id)"
                " WHERE title IS NULL AND id IN (SELECT item FROM conversation_titles"
                " WHERE source IN ('discord','console')) AND id IN (SELECT item FROM title_backup)"
            ).rowcount
        return {"restored": restored}


def legacy(path: Path, mode: str) -> dict[str, int]:
    uri = path.resolve().as_uri() + ("?mode=ro" if mode == "dry-run" else "?mode=rw")
    with sqlite3.connect(uri, uri=True) as db:
        db.execute("BEGIN" if mode == "dry-run" else "BEGIN IMMEDIATE")
        total, local = db.execute(
            "SELECT count(*),count(c.thread_key) FROM work_items w"
            " LEFT JOIN console_conversations c"
            " ON c.thread_key=w.thread_id WHERE w.thread_id IS NOT NULL AND w.title<>''"
        ).fetchone()
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        eligible = 0
        if "conversation_titles" in tables:
            # Never infer ownership from text, timestamps or a matching first message.
            proven = "SELECT item FROM conversation_titles WHERE source IN ('discord','console')"
            where = f"thread_id IS NOT NULL AND title<>'' AND id IN ({proven})"
            eligible = db.execute(f"SELECT count(*) FROM work_items WHERE {where}").fetchone()[0]
            if mode == "apply" and eligible:
                db.execute(
                    "CREATE TABLE IF NOT EXISTS title_backup(item TEXT PRIMARY KEY,title TEXT)"
                )
                db.execute(
                    "INSERT OR REPLACE INTO title_backup"
                    f" SELECT id,title FROM work_items WHERE {where}"
                )
                db.execute(f"UPDATE work_items SET title=NULL WHERE {where}")
        return dict(
            total=total,
            console=local,
            other=total - local,
            eligible=eligible,
            protected=total - eligible,
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    parser.add_argument("--mode", choices=MODES, default="dry-run")
    parser.add_argument("--expect", help="Require the digest from opening-dry-run")
    args = parser.parse_args()
    print(json.dumps(audit(args.database, args.mode, args.expect)))
