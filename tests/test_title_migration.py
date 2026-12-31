"""Legacy capture migration runs against a stopped relay or its SQLite backup."""

import sqlite3

import pytest

from scripts.audit_titles import audit


@pytest.fixture
def legacy_db(tmp_path):
    path = tmp_path / "legacy.db"
    with sqlite3.connect(path) as db:
        db.executescript("""
            CREATE TABLE work_items(id TEXT PRIMARY KEY, thread_id INTEGER, title TEXT);
            CREATE TABLE frontend_threads(thread_key INTEGER,frontend TEXT,external_id TEXT);
            CREATE TABLE console_conversations(thread_key INTEGER, name TEXT);
            CREATE TABLE console_messages(id INTEGER PRIMARY KEY,thread_key INTEGER,
                                          is_bot INTEGER,content TEXT);
        """)
        for key, (title, first) in enumerate(
            [
                ("✅ Plan", "Plan\n\nNote"),
                ("manual", "Plan"),
                ("X", "X"),
                ("No history", None),
                ("Bot", "Bot"),
                ("Case", "case"),
                ("🤖K2 Topic", "❓ Topic"),
                ("Keep", "Keep"),
                ("e" * 200, "e" * 201),
                ("🚀" + "a" * 199, "🚀" + "a" * 199),
            ],
            1,
        ):
            db.execute("INSERT INTO work_items VALUES(?,?,?)", (f"t{key}", key, title))
            db.execute(
                "INSERT INTO frontend_threads VALUES(?,?,?)",
                (key, "discord" if key == 3 else "console", f"c{key:012x}"),
            )
            db.execute("INSERT INTO console_conversations VALUES(?,?)", (key, "🏁 Old"))
            if first:
                db.execute(
                    "INSERT INTO console_messages VALUES(?,?,?,?)", (key, key, key == 5, first)
                )
        db.execute("INSERT INTO console_messages VALUES(42,2,0,'manual')")
        db.execute(
            "CREATE TABLE conversation_titles(item TEXT PRIMARY KEY,source TEXT,"
            "original TEXT,expected TEXT,since REAL,recent TEXT)"
        )
        db.execute("INSERT INTO conversation_titles VALUES('t8','manual','','',NULL,'[]')")
    return path


def test_preview_apply_undo_and_post_migration_edit(legacy_db):
    before = legacy_db.read_bytes()
    result = audit(legacy_db, "opening-dry-run")
    assert result["eligible"] == 3 and result["different"] == 3
    assert result["other"] == 1 and result["missing"] == 2 and result["known"] == 1
    assert before == legacy_db.read_bytes()
    with pytest.raises(ValueError, match="Candidate set changed"):
        audit(legacy_db, "opening-apply", "stale")
    assert audit(legacy_db, "opening-apply", result["digest"])["changed"] == 3
    assert audit(legacy_db, "opening-apply")["changed"] == 0
    with sqlite3.connect(legacy_db) as db:
        assert db.execute(
            "SELECT item,expected FROM conversation_titles WHERE source='console' ORDER BY item"
        ).fetchall() == [("t1", "Old"), ("t10", "Old"), ("t7", "Old")]
        db.execute("UPDATE work_items SET title='manual edit' WHERE id='t1'")
        db.execute("UPDATE conversation_titles SET source='manual' WHERE item='t7'")
    assert audit(legacy_db, "restore") == {"restored": 1}
    assert audit(legacy_db, "opening-restore") == {"restored": 0}
    with sqlite3.connect(legacy_db) as db:
        titles = dict(db.execute("SELECT id,title FROM work_items"))
        assert titles["t1"] == "manual edit" and titles["t7"] is None
        assert titles["t10"] == "🚀" + "a" * 199 and titles["t2"] == "manual"
        assert db.execute("SELECT count(*) FROM title_backup").fetchone() == (3,)


def test_backup_conflict_rolls_back_entire_batch(legacy_db):
    with sqlite3.connect(legacy_db) as db:
        db.execute("CREATE TABLE title_backup(item TEXT PRIMARY KEY,title TEXT)")
        db.execute("INSERT INTO title_backup VALUES('t7','existing')")
    with pytest.raises(ValueError, match="Conflicting backup"):
        audit(legacy_db, "opening-apply")
    with sqlite3.connect(legacy_db) as db:
        assert db.execute("SELECT count(title) FROM work_items").fetchone() == (10,)
        assert db.execute("SELECT * FROM title_backup").fetchall() == [("t7", "existing")]
