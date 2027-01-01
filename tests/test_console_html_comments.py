"""Exercise the authenticated HTML review endpoints with a real comment store."""

import hashlib
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from aiohttp import web

from claude_discord.console.auth import ConsoleAuthConfig, ConsoleAuthenticator
from claude_discord.console.html_comments import VIEW_HEADERS, inline_images, insert_overlay
from claude_discord.console.server import ConsoleServer
from claude_discord.console.work_repo import WorkItemRepository
from claude_discord.database.html_comment_repo import HtmlCommentRepository
from tests.console_http import console_api, console_http
from tests.panel_clients import AUTH, TOKEN, WRITE

URL = "/console/api/html-comments"
VIEW = URL + "/view"
OVERLAY = (Path(__file__).parents[1] / "claude_discord/console/static/html_overlay.js").read_text()
SWITCH = "/console/api/preview/html-comments"
REF = "/console/api/files/42/" + "a" * 32 + "/report%20one.html"
ANCHOR = {
    "kind": "text",
    "exact": "quote\n```\nend",
    "prefix": "before",
    "suffix": "after",
    "start": 6,
}
CREATE = {"path": REF, "anchor": ANCHOR, "body": "Change this"}


@pytest.fixture
async def review(tmp_path):
    work = WorkItemRepository(str(tmp_path / "db"))
    await work.init_db()
    api = console_api()
    api.html_comment_repo = HtmlCommentRepository(str(tmp_path / "db"))
    await api.html_comment_repo.init_db()
    settings = SimpleNamespace(get=AsyncMock(return_value="on"), set=AsyncMock())
    api.components = SimpleNamespace(backend_settings=SimpleNamespace(repo=settings))
    server = ConsoleServer(api, work, ConsoleAuthenticator(ConsoleAuthConfig(token=TOKEN)), port=0)
    file = tmp_path / "42" / ("a" * 32) / "report one.html"
    file.parent.mkdir(parents=True)
    file.write_text("hello")
    server.sessions = SimpleNamespace(frontend=SimpleNamespace(files_dir=tmp_path))
    server._deliver = AsyncMock(return_value=web.Response(status=202))
    async with console_http(server) as client:
        client.api = api
        yield client, settings, file, server._deliver


async def test_routes_404_while_switch_off(review):
    client, settings, _, _ = review
    settings.get.return_value = None
    assert not (await (await client.get(SWITCH, headers=AUTH)).json())["enabled"]
    for method, suffix in [
        ("GET", ""),
        ("POST", ""),
        ("POST", "/x/replies"),
        ("POST", "/x/resolve"),
        ("GET", "/view?path=" + REF),
    ]:
        res = await client.request(method, URL + suffix, headers=WRITE)
        assert res.status == 404 and (await res.json())["error"] == "Preview disabled"
    assert (await client.post(SWITCH, headers=WRITE, json={"enabled": True})).status == 200
    settings.set.assert_awaited_once_with("console.preview.html_comments", "on")


async def test_get_returns_html_only_when_revision_changes(review):
    client, _, file, _ = review
    params = {"path": REF}
    rev = hashlib.sha256(b"hello").hexdigest()
    data = await (await client.get(URL, params=params, headers=AUTH)).json()
    assert data == {
        "thread": "t42",
        "html": "hello",
        "revision": rev,
        "comments": [],
        "working": False,
    }
    params["since"] = rev
    await client.post(URL, json=CREATE, headers=WRITE)
    data = await (await client.get(URL, params=params, headers=AUTH)).json()
    assert "html" not in data and len(data["comments"]) == 1
    file.write_text('<img src="plot.png">')
    (file.parent / "plot.png").write_bytes(b"abc")
    data = await (await client.get(URL, params=params, headers=AUTH)).json()
    assert data["revision"] != rev and "data:image/png;base64,YWJj" in data["html"]


async def test_get_reports_whether_the_owning_thread_is_working(review):
    client = review[0]
    client.api._running_thread_ids.return_value = {42}
    data = await (await client.get(URL, params={"path": REF}, headers=AUTH)).json()
    assert data["working"] is True
    client.api._running_thread_ids.return_value = {7}
    data = await (await client.get(URL, params={"path": REF}, headers=AUTH)).json()
    assert data["working"] is False


async def test_get_refuses_upload_key_and_discord_urls(review):
    client, _, file, _ = review
    file.unlink()
    other = file.parents[2] / "other.html"
    other.write_text("private")
    file.symlink_to(other)
    for path in [REF, REF.replace("/42/", "/0/"), "https://cdn.discordapp.com/a.html", "a.html"]:
        assert (await client.get(URL, headers=AUTH, params={"path": path})).status == 404
        assert (await client.post(URL, headers=WRITE, json={**CREATE, "path": path})).status == 404


async def test_get_oversize_is_413(review):
    client, _, file, _ = review
    file.write_bytes(b"x" * (10 * 1024 * 1024))
    assert (await client.get(URL, headers=AUTH, params={"path": REF})).status == 200
    file.write_bytes(b"x" * (10 * 1024 * 1024 + 1))
    assert (await client.get(URL, headers=AUTH, params={"path": REF})).status == 413


async def test_get_invalid_utf8_decodes_with_replacement(review):
    client, _, file, _ = review
    file.write_bytes(b"x\xff")
    res = await client.get(URL, headers=AUTH, params={"path": REF})
    assert (await res.json())["html"] == "x\ufffd"


def test_inline_images_unique_basename_only(tmp_path):
    first, second = (tmp_path / "42" / (c * 32) for c in "ab")
    for folder in (first, second):
        folder.mkdir(parents=True)
        (folder / "chart.png").write_bytes(b"abc")
    (first / "ok.jpg").write_bytes(b"abc")
    (first / "link.jpg").symlink_to(first / "ok.jpg")
    (first / "big.gif").write_bytes(b"x" * (2 * 1024 * 1024 + 1))
    unchanged = """<img src="chart.png"><img src=link.jpg><img src=big.gif>
    <img src="//host/ok.jpg"><img src="/ok.jpg"><img src="https://host/ok.jpg">
    <script>const s = 'url(ok.jpg)'</script><p>url(ok.jpg)</p>"""
    html = """<IMG SRC='dir/ok.jpg'><style>a{background:url("ok.jpg")}</style>
    <p style="background:url(./ok.jpg)">"""
    assert inline_images(unchanged + html, tmp_path, "42") == unchanged + html.replace(
        "dir/ok.jpg", "ok.jpg"
    ).replace("./ok.jpg", "ok.jpg").replace("ok.jpg", "data:image/jpeg;base64,YWJj")
    assert inline_images(html, tmp_path, "../42") == html


def test_repeated_images_have_a_total_budget(tmp_path):
    folder = tmp_path / "42" / ("a" * 32)
    folder.mkdir(parents=True)
    (folder / "a.png").write_bytes(b"x" * 1024 * 1024)
    result = inline_images("<img src=a.png>" * 24, tmp_path, "42")
    assert "data:image/png" in result and len(result) < 20_000_000


async def test_create_delivers_message_to_thread(review):
    client, _, file, deliver = review
    res = await client.post(URL, headers=WRITE, json=CREATE)
    assert res.status == 201
    comment = (await res.json())["comment"]
    target, message, who = deliver.await_args.args
    assert target == "t42" and who == comment["replies"][0]["who"]
    assert deliver.await_args.kwargs == {"metered": True}
    assert str(file) in message and comment["id"] in message and "needs_agent" in message
    quoted = message.split("````")[1]
    assert all(ANCHOR[key] in quoted for key in ("prefix", "exact", "suffix"))
    assert "Change this" in message and "in place" in message
    assert f"/api/html-comments/{comment['id']}/replies" in message


async def test_writes_need_csrf_header(review):
    client, *_ = review
    for path in (SWITCH, URL, URL + "/x/replies", URL + "/x/resolve"):
        assert (await client.post(path, headers=AUTH, json=CREATE)).status == 403


async def test_person_reply_reopens_resolved(review):
    client, _, _, deliver = review
    deliver.return_value = web.Response(status=503)
    result = await (await client.post(URL, json=CREATE, headers=WRITE)).json()
    assert result["delivery"] == "failed"
    url = URL + "/" + result["comment"]["id"]
    res = await client.post(url + "/resolve", headers=WRITE)
    assert (await res.json())["comment"]["status"] == "resolved"
    assert deliver.await_count == 1
    deliver.side_effect = RuntimeError()
    res = await client.post(url + "/replies", json={"body": "Again"}, headers=WRITE)
    data = await res.json()
    assert data["comment"]["status"] == "needs_agent" and data["delivery"] == "failed"
    assert len(data["comment"]["replies"]) == 2 and "Again" in deliver.await_args.args[1]


async def test_element_delivery_and_validation(review):
    client, _, _, deliver = review
    for invalid in [{"anchor": {}}, {"body": "  "}]:
        res = await client.post(URL, json={**CREATE, **invalid}, headers=WRITE)
        assert res.status == 400
    deliver.assert_not_awaited()
    anchor = {
        "kind": "element",
        "tag": "img",
        "selector": "#chart",
        "text": "sales\n````",
        "box": [0, 0, 1, 1],
    }
    res = await client.post(URL, json={**CREATE, "anchor": anchor}, headers=WRITE)
    assert res.status == 201
    quote = deliver.await_args.args[1].split("`````")[1]
    assert "#chart" in quote and "sales\n````" in quote


def test_images_never_follow_directory_symlinks(tmp_path):
    root = tmp_path / "files"
    (root / "42").mkdir(parents=True)
    outside = tmp_path / "private"
    outside.mkdir()
    (outside / "secret.png").write_bytes(b"abc")
    (root / "42" / ("b" * 32)).symlink_to(outside)
    (root / "43").symlink_to(tmp_path)
    html = "<img src=secret.png>"
    for key in ("42", "43"):
        assert inline_images(html, root, key) == html


def test_inline_images_long_whitespace_before_boolean_attribute_and_tag_end(tmp_path):
    folder = tmp_path / "42" / ("a" * 32)
    folder.mkdir(parents=True)
    (folder / "plot.png").write_bytes(b"abc")
    spaces = " " * 100_000
    html = f"<img{spaces}hidden src='plot.png'{spaces}>"
    assert inline_images(html, tmp_path, "42") == html.replace(
        "plot.png", "data:image/png;base64,YWJj"
    )


async def test_view_serves_the_document_with_the_overlay_under_the_sandbox_policy(review):
    client, _, file, _ = review
    page = "<!doctype html>\n<html lang=en><head><title>t</title></head><p><img src=plot.png>"
    file.write_text(page)
    (file.parent / "plot.png").write_bytes(b"abc")
    res = await client.get(VIEW, params={"path": REF, "rev": "x"}, headers=AUTH)
    assert res.status == 200
    assert res.headers["Content-Type"] == "text/html; charset=utf-8"
    head = "<!doctype html>\n<html lang=en><head>"
    script = "<script>" + OVERLAY + "</script>"
    rest = page[len(head) :].replace("plot.png", "data:image/png;base64,YWJj")
    assert await res.text() == head + script + rest
    # The policy the document runs under; the Console's own framing ban must not apply.
    assert res.headers["Content-Security-Policy"] == VIEW_HEADERS["Content-Security-Policy"]
    assert res.headers["Content-Security-Policy"].startswith("sandbox allow-scripts; ")
    assert "frame-ancestors 'self'" in res.headers["Content-Security-Policy"]
    assert "frame-ancestors 'none'" not in res.headers["Content-Security-Policy"]
    assert res.headers["X-Frame-Options"] == "SAMEORIGIN"
    assert res.headers["Cache-Control"] == "no-store"
    assert res.headers["X-Content-Type-Options"] == "nosniff"
    # The URL names the file; it must not leave in a Referer.
    assert res.headers["Referrer-Policy"] == "no-referrer"


async def test_view_refuses_what_the_comment_api_refuses(review):
    client, _, file, _ = review
    assert (await client.get(VIEW, params={"path": REF})).status == 401
    for path in [REF.replace("/42/", "/0/"), REF.replace(".html", ".txt"), "a.html", ""]:
        assert (await client.get(VIEW, params={"path": path}, headers=AUTH)).status == 404
    assert (await client.get(VIEW, headers=AUTH)).status == 404
    file.write_bytes(b"x" * (10 * 1024 * 1024 + 1))
    assert (await client.get(VIEW, params={"path": REF}, headers=AUTH)).status == 413
    file.write_bytes(b"x\xff")
    res = await client.get(VIEW, params={"path": REF}, headers=AUTH)
    assert (await res.text()).endswith("</script>x\ufffd")


@pytest.mark.parametrize(
    ("page", "at"),
    [
        ("<p>x", 0),
        ("\ufeff<!DOCTYPE html><p>x", len("\ufeff<!DOCTYPE html>")),
        ("<!doctype html><!-- c --> <HTML a='>'>\n<head\tid=x>t", 50),
        ("<html><head>t", len("<html><head>")),
        # Ambiguous markup falls back to the doctype boundary.
        ("<!doctype html><head <b>", len("<!doctype html>")),
        ("<!doctype html><p><head>", len("<!doctype html>")),
        ("<!-- <head> --><p>", 0),
    ],
)
def test_insert_overlay_placement(page, at):
    assert insert_overlay(page, "o()") == page[:at] + "<script>o()</script>" + page[at:]


def test_overlay_cannot_leave_script_data_state():
    # Either sequence would let the reviewed page's markup end or reopen the overlay script.
    assert "</script" not in OVERLAY.lower() and "<!--" not in OVERLAY
    with pytest.raises(ValueError):
        insert_overlay("<p>", "a('</SCRIPT>')")
    with pytest.raises(ValueError):
        insert_overlay("<p>", "a('<!--')")


EDIT = URL + "/edit"


async def test_edit_source_and_undo(review):
    client, _, file, deliver = review
    script = b"<script>document.querySelector('div').append('generated')</script>"
    raw = b"<!doctype html>\r\n<div><p CLASS='x'>old</p>\r\n" + script + b"</div>"
    file.write_bytes(raw)
    data = await (await client.get(EDIT, params={"path": REF}, headers=AUTH)).json()
    assert data["revision"] == hashlib.sha256(raw).hexdigest()
    view = await client.get(
        VIEW, params={"path": REF, "edit": "1", "rev": data["revision"]}, headers=AUTH
    )
    html = await view.text()
    assert 'data-hc-id="1"' in html and script.decode() in html
    body = {"path": REF, "revision": data["revision"], "patches": [[1, "<p CLASS='x'>新</p>"]]}
    res = await client.post(EDIT, headers=WRITE, json=body)
    assert res.status == 200
    assert file.read_bytes() == raw.replace(b"old", "新".encode())
    assert (await client.post(EDIT, headers=WRITE, json=body)).status == 409
    undo = {"path": REF, "revision": (await res.json())["revision"], "undo": True}
    assert (await client.post(EDIT, headers=WRITE, json=undo)).status == 200
    assert file.read_bytes() == raw
    deliver.assert_not_awaited()


async def test_edit_rejects_untrusted_requests(review):
    client, settings, file, _ = review
    file.write_bytes(b"<div><p>x</p></div>")
    body = {
        "path": REF,
        "revision": hashlib.sha256(file.read_bytes()).hexdigest(),
        "patches": [[1, ""]],
    }
    assert (await client.post(EDIT, json=body)).status in {401, 403}
    for path in [
        REF.replace("/42/", "/0/"),
        REF.replace("/42/", "/43/"),
        REF.replace("report", "..%2Freport"),
    ]:
        assert (await client.post(EDIT, headers=WRITE, json={**body, "path": path})).status == 404
    for patches in [[], [[0, ""], [1, ""]], [[True, ""]], [[1, 4]], [[99, ""]], [[-1, ""]]]:
        assert (
            await client.post(EDIT, headers=WRITE, json={**body, "patches": patches})
        ).status == 400
    settings.get.return_value = None
    assert (await client.post(EDIT, headers=WRITE, json=body)).status == 404
    assert file.read_bytes() == b"<div><p>x</p></div>"


async def test_edit_size_boundaries_and_stale_undo(review):
    client, _, file, _ = review
    file.write_bytes(b"<p>ok</p>")
    body = {"path": REF, "revision": hashlib.sha256(file.read_bytes()).hexdigest()}
    full = "<p>" + "x" * (10 * 1024 * 1024 - 7) + "</p>"
    for value, status in [(full + "x", 413), (full, 200)]:
        res = await client.post(EDIT, headers=WRITE, json={**body, "patches": [[0, value]]})
        assert res.status == status
    assert file.read_bytes() == full.encode()
    file.write_bytes(b"updated by agent")
    undo = {"path": REF, "revision": hashlib.sha256(file.read_bytes()).hexdigest(), "undo": True}
    assert (await client.post(EDIT, headers=WRITE, json=undo)).status == 409
    assert file.read_bytes() == b"updated by agent"


async def test_edit_refuses_symlink_and_invalid_utf8(review):
    client, _, file, _ = review
    file.unlink()
    other = file.with_name("other.html")
    other.write_bytes(b"<p>x</p>")
    file.symlink_to(other)
    assert (await client.get(EDIT, params={"path": REF}, headers=AUTH)).status == 404
    file.unlink()
    file.write_bytes(b"<p>\xff</p>")
    assert (await client.get(EDIT, params={"path": REF}, headers=AUTH)).status == 400


def test_source_offsets_preserve_multibyte_gaps_and_images():
    from claude_discord.console.html_edit import Source

    html = "\ufeff😀\r\n<main>あ<img src='a.png'>\n<p>文</p></main>"
    src = Source(html)
    assert src.marked().count("data-hc-id=") == 3
    assert src.patch([[2, "<p>変更</p>"]]) == html.replace("文", "変更").encode()


async def test_edit_rejects_changes_by_agent_and_mismatched_view(review):
    client, _, file, _ = review
    file.write_bytes(b"<p>before</p>")
    rev = hashlib.sha256(file.read_bytes()).hexdigest()
    file.write_bytes(b"<p>agent</p>")
    res = await client.get(VIEW, params={"path": REF, "edit": "1", "rev": rev}, headers=AUTH)
    assert res.status == 409
    body = {"path": REF, "revision": rev, "patches": [[0, "<p>human</p>"]]}
    assert (await client.post(EDIT, headers=WRITE, json=body)).status == 409
    assert file.read_bytes() == b"<p>agent</p>"


@pytest.mark.parametrize(
    "href",
    [
        "javascript:alert(1)",
        "java&#9;script:x",
        "&#x4a;AVASCRIPT:x",
        "data:text/html,x",
        "//host",
        r"\evil",
        "file:///tmp",
        "vbscript:bad",
    ],
)
async def test_reject_unsafe_links_in_preview_and_save(review, href):
    client, _, file, _ = review
    file.write_bytes(b"<p>ok</p>")
    body = {
        "path": REF,
        "revision": hashlib.sha256(file.read_bytes()).hexdigest(),
        "patches": [[0, f'<p><a href="{href}">ok</a></p>']],
    }
    for extra in [{"preview": True}, {}]:
        assert (await client.post(EDIT, headers=WRITE, json={**body, **extra})).status == 400
    assert file.read_bytes() == b"<p>ok</p>"


async def test_insert_diff_history_restore_and_conflict(review):
    client, _, file, deliver = review
    file.write_bytes(b"<p>start</p>\r\n<script>chart()</script>")
    original = file.read_bytes()

    async def post(**opts):
        body = {"path": REF, "revision": hashlib.sha256(file.read_bytes()).hexdigest(), **opts}
        return await client.post(EDIT, headers=WRITE, json=body)

    links = "".join(
        f'<a href="{url}">link</a>'
        for url in ["https://example.org", "http://a", "mailto:a@b", "#a", "../file", "/path"]
    )
    insert = (
        "<p>start</p><p>" + links + "</p><ul><li>X</li></ul><ol><li>Y</li></ol>"
        "<table><tbody><tr><td>A</td></tr></tbody></table>"
    )
    patches = [[0, insert]]
    diff = await (await post(patches=patches, preview=True)).json()
    assert "table" in diff["diff"] and file.read_bytes() == original
    assert (await post(patches=patches)).status == 200
    assert file.read_bytes() == original.replace(b"<p>start</p>", insert.encode())
    for i in range(21):
        assert (await post(patches=[[0, f"<p>{i}</p>"]])).status == 200
    meta = await (await client.get(EDIT, params={"path": REF}, headers=AUTH)).json()
    assert len(meta["history"]) == 20
    old = meta["history"][-1]
    assert old["size"] > 0 and old["time"] > 0
    version = old["id"]
    diff = await (await post(version=version, preview=True)).json()
    assert "<p>0</p>" in diff["diff"] and file.read_bytes().startswith(b"<p>20</p>")
    assert (await post(version=version)).status == 200
    assert file.read_bytes().startswith(b"<p>0</p>")
    assert (await post(version=version, revision=meta["revision"])).status == 409
    assert (await post(patches=patches, preview=True, revision=meta["revision"])).status == 409
    assert (await post(version="../../escape")).status == 400
    assert (await post(undo=True)).status == 200
    assert file.read_bytes().startswith(b"<p>20</p>")
    deliver.assert_not_awaited()


async def test_legacy_snapshot_and_history_symlinks(review):
    from claude_discord.console.html_edit import _backup, _folder, digest

    client, _, file, _ = review
    rev = digest(file.read_bytes())
    _backup(file).write_bytes(rev.encode() + b"<p>old</p>")
    body = {"path": REF, "revision": rev, "version": "legacy"}
    data = await (await client.get(EDIT, params={"path": REF}, headers=AUTH)).json()
    assert data["history"][0]["id"] == "legacy" and data["canUndo"]
    assert (await client.post(EDIT, headers=WRITE, json=body)).status == 200
    assert file.read_bytes() == b"<p>old</p>"
    folder = _folder(file)
    snap = next(folder.iterdir())
    snap.unlink()
    snap.symlink_to(file)
    assert (await client.get(EDIT, params={"path": REF}, headers=AUTH)).status == 400
    snap.unlink()
    folder.rmdir()
    folder.symlink_to(file.parent, target_is_directory=True)
    assert (await client.get(EDIT, params={"path": REF}, headers=AUTH)).status == 400


async def test_source_fields_style_and_leaf_text(review):
    client, _, file, deliver = review
    raw = (
        b"<head><link rel='stylesheet' href='a.css'><style media='all'>.x{}</style></head>\r\n"
        b"""<div data-note="class='other'" class = 'old' onclick="call()" style="color:red">"""
        b"""<p id=x>A &amp; B</p>"""
        b"<script>paint('A &amp; B')</script></div><style>.y{}</style>"
    )
    file.write_bytes(raw)
    meta = await (await client.get(EDIT, params={"path": REF}, headers=AUTH)).json()
    assert meta["styles"] == [".x{}", ".y{}"]
    assert meta["tree"][1]["attrs"] == {"class": "old"}
    body = {
        "path": REF,
        "revision": meta["revision"],
        "patches": [
            [0, {"attrs": {"class": "one two"}}],
            [1, {"attrs": {"id": "intro"}, "text": "<p> & 新"}],
        ],
        "styles": [[1, ".y{color:blue}"]],
    }
    res = await client.post(EDIT, headers=WRITE, json={**body, "preview": True})
    assert res.status == 200 and "intro" in (await res.json())["diff"]
    assert file.read_bytes() == raw
    res = await client.post(EDIT, headers=WRITE, json=body)
    assert res.status == 200
    expected = (
        raw.replace(b"'old'", b"'one two'")
        .replace(b"id=x>A &amp; B", 'id="intro">&lt;p&gt; &amp; 新'.encode())
        .replace(b".y{}", b".y{color:blue}")
    )
    assert file.read_bytes() == expected
    assert (await client.post(EDIT, headers=WRITE, json=body)).status == 409
    assert (
        await client.post(
            EDIT,
            headers=WRITE,
            json={"path": REF, "revision": (await res.json())["revision"], "undo": True},
        )
    ).status == 200
    assert file.read_bytes() == raw
    deliver.assert_not_awaited()


async def test_invalid_fields_styles_and_non_leaf_replacements(review):
    client, _, file, _ = review
    raw = b"<style>.x{}</style><div><p>text</p><script>render()</script></div>"
    file.write_bytes(raw)
    base = {"path": REF, "revision": hashlib.sha256(raw).hexdigest()}
    invalid = [{"id": x} for x in ['"', "'", "<", ">", "x\ny", "a b", "a\x7f", None, 42]]
    invalid += [{"class": "x\tbad"}, {"style": "color:red"}, {"onclick": "run()"}, {"href": "#x"}]
    cases = [{"patches": [[1, {"attrs": attrs}]]} for attrs in invalid]
    cases += [{"styles": [[0, css]]} for css in ["a</STYLE >x", "</style", "x\0", 123]]
    cases += [
        {"styles": [[1, "x"]]},
        {"patches": [[0, {"text": "bad"}]]},
        {"patches": [[2, {"text": "bad"}]]},
    ]
    for payload in cases:
        res = await client.post(EDIT, headers=WRITE, json={**base, **payload})
        assert res.status == 400, payload
    assert file.read_bytes() == raw


async def test_start_tag_only_and_style_only(review):
    client, _, file, _ = review
    raw = b"""<style type="text/css">p{}</style><p CLASS="old" data-test="x > y">ok</p>"""
    file.write_bytes(raw)
    base = {"path": REF, "revision": hashlib.sha256(raw).hexdigest()}
    fields = {"class": "", "id": "new"}
    res = await client.post(EDIT, headers=WRITE, json={**base, "patches": [[0, {"attrs": fields}]]})
    assert res.status == 200
    assert file.read_bytes() == raw.replace(b' CLASS="old"', b"").replace(b">ok", b' id="new">ok')
    base["revision"] = (await res.json())["revision"]
    before = file.read_bytes()
    res = await client.post(EDIT, headers=WRITE, json={**base, "styles": [[0, "p{color:red}"]]})
    assert res.status == 200 and file.read_bytes() == before.replace(b"p{}", b"p{color:red}")


async def test_comment_activity_tracks_live_delivery_not_thread_busy(review):
    import asyncio

    from claude_discord import html_activity, live_runs

    client, _, _, deliver = review
    client.api._running_thread_ids.return_value = {42}
    gate = asyncio.Event()
    started = asyncio.Event()
    done = asyncio.Event()
    tasks = []
    live = live_runs.LiveRun(SimpleNamespace(inject_user_message=AsyncMock(return_value=True)))

    async def execute():
        await gate.wait()
        live_runs.register(42, live)
        started.set()
        try:
            await done.wait()
        finally:
            live_runs.unregister(42, live)

    async def dispatch(*args, **kwargs):
        if not tasks:
            tasks.append(asyncio.create_task(execute()))
        else:
            assert await live_runs.try_inject(42, args[1])
        return web.Response(status=202)

    async def states():
        data = await (await client.get(URL, params={"path": REF}, headers=AUTH)).json()
        return [c.get("activity") for c in data["comments"]]

    deliver.side_effect = dispatch
    try:
        one = (await (await client.post(URL, headers=WRITE, json=CREATE)).json())["comment"]
        assert await states() == ["next"]
        gate.set()
        await started.wait()
        assert await states() == ["thinking"]
        two = (await (await client.post(URL, headers=WRITE, json=CREATE)).json())["comment"]
        await client.post(URL, headers=WRITE, json=CREATE)
        assert await states() == ["thinking", "next", "queued"]
        assert not html_activity.states(43)
        await client.post(URL + "/" + one["id"] + "/resolve", headers=WRITE)
        assert await states() == [None, "thinking", "next"]
        await client.api.html_comment_repo.reply(two["id"], "agent", "Done", "42")
        assert await states() == [None, None, "thinking"]
    finally:
        done.set()
        gate.set()
        await asyncio.gather(*tasks)
    assert await states() == [None, None, None]
    deliver.side_effect = None
    deliver.return_value = web.Response(status=503)
    await client.post(URL, headers=WRITE, json=CREATE)
    assert await states() == [None, None, None, None]


@pytest.mark.parametrize("extension", ["md", "MARKDOWN"])
async def test_markdown_comments_never_load_as_scripted_html(review, extension):
    client, settings, file, deliver = review
    ref = REF.replace(".html", "." + extension)
    doc = file.with_suffix("." + extension)
    source = "# Title\n\n<script>alert(1)</script>"
    doc.write_text(source)
    params = {"path": ref}
    data = await (await client.get(URL, params=params, headers=AUTH)).json()
    assert data["markdown"] == source and "html" not in data
    for edit in ("0", "1"):
        res = await client.get(VIEW, params={**params, "edit": edit}, headers=AUTH)
        assert res.status == 404
    posted = await client.post(URL, json={**CREATE, **params}, headers=WRITE)
    comment = (await posted.json())["comment"]
    assert "Markdown comment" in deliver.await_args.args[1]
    assert str(doc) in deliver.await_args.args[1]
    resolve = URL + "/" + comment["id"] + "/resolve"
    assert (await client.post(resolve, json={}, headers=WRITE)).status == 200
    settings.get.return_value = "off"
    for endpoint in (URL, URL + "/edit", VIEW):
        assert (await client.get(endpoint, params=params, headers=AUTH)).status == 404


async def test_markdown_source_conflicts_and_history(review):
    client, _, file, deliver = review
    ref = REF.replace(".html", ".md")
    doc = file.with_suffix(".md")
    raw = "# 😀\r\n\r\n- 一\r\n- 二\r\n"
    doc.write_bytes(raw.encode())
    params = {"path": ref}

    async def read():
        return await (await client.get(EDIT, params=params, headers=AUTH)).json()

    info = await read()
    assert info["markdown"] == raw and "tree" not in info
    body = {**params, "revision": info["revision"], "markdown": raw.replace("二", "三")}
    diff = await client.post(EDIT, headers=WRITE, json={**body, "preview": True})
    assert "+- 三" in (await diff.json())["diff"] and doc.read_bytes() == raw.encode()
    for bad in ({**body, "patches": []}, {**body, "markdown": 1}, {**body, "path": REF}):
        assert (await client.post(EDIT, headers=WRITE, json=bad)).status in (400, 409)
    assert (await client.post(EDIT, headers=WRITE, json=body)).status == 200
    assert doc.read_bytes() == body["markdown"].encode()
    assert (await client.post(EDIT, headers=WRITE, json=body)).status == 409
    info = await read()
    assert info["canUndo"] and len(info["history"]) == 1
    restore = {**params, "revision": info["revision"], "version": info["history"][0]["id"]}
    assert (await client.post(EDIT, headers=WRITE, json=restore)).status == 200
    assert doc.read_bytes() == raw.encode()
    doc.write_text("external")
    assert (await client.post(EDIT, headers=WRITE, json=restore)).status == 409
    assert doc.read_text() == "external"
    deliver.assert_not_awaited()


async def test_comment_draft_streams_only_that_comments_text(review):
    import asyncio

    from claude_discord import html_activity, live_runs

    client, _, _, deliver = review
    client.api._running_thread_ids.return_value = {42}
    started = asyncio.Event()
    done = asyncio.Event()
    tasks = []
    sent = []
    live = live_runs.LiveRun(SimpleNamespace(inject_user_message=AsyncMock(return_value=True)))

    async def execute():
        live_runs.register(42, live)
        started.set()
        try:
            await done.wait()
        finally:
            live_runs.unregister(42, live)

    async def dispatch(*args, **kwargs):
        sent.append(args[1])
        if not tasks:
            tasks.append(asyncio.create_task(execute()))
        else:
            assert await live_runs.try_inject(42, args[1])
        return web.Response(status=202)

    async def drafts():
        data = await (await client.get(URL, params={"path": REF}, headers=AUTH)).json()
        return [c.get("draft") for c in data["comments"]]

    deliver.side_effect = dispatch
    try:
        one = (await (await client.post(URL, headers=WRITE, json=CREATE)).json())["comment"]
        await started.wait()
        html_activity.stream(42, "Reading")
        html_activity.stream(43, "another conversation")
        assert await drafts() == ["Reading"]
        html_activity.stream(42, "Reading the file.", complete=True)
        html_activity.stream(42, "Fixed")
        assert await drafts() == ["Reading the file.\n\nFixed"]

        two = (await (await client.post(URL, headers=WRITE, json=CREATE)).json())["comment"]
        html_activity.stream(42, "Fixed the heading.", complete=True)
        assert await drafts() == ["Reading the file.\n\nFixed the heading.", None]
        html_activity.read(42, "An unrelated instruction in the chat")
        html_activity.stream(42, "Unrelated work")
        assert await drafts() == ["Reading the file.\n\nFixed the heading.", None]

        await client.api.html_comment_repo.reply(one["id"], "agent", "Done", "42")
        assert await drafts() == [None, None]  # The reply replaced the draft; two is not read yet.
        html_activity.read(42, sent[1])
        html_activity.stream(42, "Second")
        assert await drafts() == [None, "Second"]
        await client.post(URL + "/" + two["id"] + "/resolve", headers=WRITE)
        assert await drafts() == [None, None]
    finally:
        done.set()
        await asyncio.gather(*tasks)
    assert not html_activity.states(42)
