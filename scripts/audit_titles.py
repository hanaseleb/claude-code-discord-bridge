"""Audit title overlays without reading message bodies. Dry run unless explicitly applied."""

import argparse
import json
import sqlite3
from pathlib import Path


def audit(path: Path, mode: str = "dry-run") -> dict[str, int]:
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
            if mode == "restore" and "title_backup" in tables:
                db.execute(
                    "UPDATE work_items SET title=(SELECT title FROM title_backup WHERE item=id)"
                    f" WHERE title IS NULL AND id IN ({proven})"
                    " AND id IN (SELECT item FROM title_backup)"
                )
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
    parser.add_argument("--mode", choices=["dry-run", "apply", "restore"], default="dry-run")
    args = parser.parse_args()
    print(json.dumps(audit(args.database, args.mode)))
