# /// script
# requires-python = ">=3.12"
# dependencies = ["aiohttp==3.14.5","cryptography==51.0.1","mcp==1.30.0","pillow==13.0.0","psutil==7.2.2","playwright==1.66.0"]
# ///
import asyncio
import hashlib
import inspect
import json
import os
from pathlib import Path
import sys
import tempfile

from aiohttp import web
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from storage import atomic, load, b64, info, CHUNK
from wire import application, Remote, initialize
from tls_config import server_tls
from test_agy import fake_agy
from test_claude import fake_claude

HUB = Path(__file__).resolve().with_name("hub.py")
PHOTO = __import__("base64").b64decode(
    "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA"
)


# Copy this function to an isolated executable so tests never call the real Codex.
def fake_codex():
    import hashlib
    import json
    from pathlib import Path
    import signal
    import sys
    import uuid

    args = sys.argv[1:]
    if "--version" in args:
        print("codex fixture")
        return
    if "models" in args:

        def model(slug, levels):
            return {
                "slug": slug,
                "visibility": "list",
                "default_reasoning_level": "low",
                "supported_reasoning_levels": [
                    {"effort": x, "description": x} for x in levels
                ],
            }

        print(
            json.dumps(
                {
                    "models": [
                        model("fixture-model", ["low", "high"]),
                        model("fixture-mini", ["low"]),
                    ]
                }
            )
        )
        return

    assert "app-server" in args
    if "--help" in args:
        print("app-server --stdio --listen stdio://")
        return

    def emit(**params):
        print(json.dumps(params, ensure_ascii=False), flush=True)

    def notify(method, **attrs):
        emit(method=method, params=dict(threadId=tid, **attrs))

    def reply(**content):
        emit(id=request["id"], result=content)

    def inputs():
        parts = params["input"]
        text = "".join(i["text"] for i in parts if i["type"] == "text")
        for part in parts:
            if part["type"] == "localImage":
                path = part["path"]
                assert path in text
                text += "\n" + hashlib.sha256(Path(path).read_bytes()).hexdigest()
        return text

    def deltas(text, phase):
        item = dict(type="agentMessage", id=str(uuid.uuid4()), phase=phase, text="")
        notify("item/started", turnId=rid, item=item)
        for delta in (text[:3], text[3:]):
            notify(
                "item/agentMessage/delta", turnId=rid, itemId=item["id"], delta=delta
            )
        item["text"] = text
        return item

    def finish(status="completed"):
        if status == "completed":
            notify("item/completed", turnId=rid, item=deltas(answer, "final_answer"))
        notify("turn/completed", turn=dict(id=rid, status=status, items=[], error=None))

    signal.alarm(45)  # Expire a blocked test fixture even if the controller fails.
    for line in sys.stdin:
        request = json.loads(line)
        op = request["method"]
        params = request.get("params", {})
        if op == "initialize":
            reply(
                userAgent="codex-test",
                codexHome="/test",
                platformFamily="unix",
                platformOs="macos",
            )
        elif op == "initialized":
            continue
        elif op in ("thread/start", "thread/resume"):
            assert params["sandbox"] == "danger-full-access"
            assert params["approvalPolicy"] == "never"
            tid = params["threadId"] if op == "thread/resume" else str(uuid.uuid4())
            reply(thread=dict(id=tid, status={"type": "idle"}))
        elif op == "turn/start":
            assert params["threadId"] == tid
            rid = str(uuid.uuid4())
            turn = dict(id=rid, status="inProgress", items=[], error=None)
            prompt = inputs()
            model = params.get("model") or "default"
            effort = params.get("effort") or "default"
            answer = f"{prompt}\n[CLI model={model} effort={effort}]"
            if prompt == "跨页":
                answer = "图" + "🌱" * 24500 + answer
            reply(turn=turn)
            notify("turn/started", turn=turn)
            if prompt.startswith("等待追加"):
                notify(
                    "item/reasoning/textDelta",
                    turnId=rid,
                    itemId="internal",
                    delta="PRIVATE_TEST",
                )
                # No completed event until the controller sees the deltas and steers.
                partial = deltas("已收到任务，正在检查文件。", "commentary")
            else:
                finish()
        elif op == "turn/steer":
            if params["threadId"] != tid or params["expectedTurnId"] != rid:
                emit(id=request["id"], error=dict(code=-32600, message="stale turn"))
                continue
            incoming = inputs()
            if incoming == "模拟拒绝":
                emit(
                    id=request["id"],
                    error=dict(code=-32600, message="rejected by fixture"),
                )
                continue
            reply(turnId=rid)
            notify("item/completed", turnId=rid, item=partial)
            answer += "\n执行追加指令：" + incoming
            if incoming == "再看布局":
                partial = deltas("正在检查页面布局。", "commentary")
            else:
                finish()
        elif op == "turn/interrupt":
            assert params["turnId"] == rid
            reply()
            finish("interrupted")
        elif "id" in request:
            emit(id=request["id"], error=dict(code=-32601, message=op))


def check_selection(result, model, effort):
    """Verify both stored settings and the real arguments received by the test CLI."""
    status = result["status"]
    assert status["state"] == "done", result
    assert status["model"] == model and status["effort"] == effort, status
    expected = f"[CLI model={model or 'default'} effort={effort or 'default'}]"
    assert expected in result["result"], result


async def until(func, timeout=12):
    async with asyncio.timeout(timeout):
        while True:
            r = await func()
            if r:
                return r
            await asyncio.sleep(0.12)


async def rejected(call):
    try:
        await call
    except (ValueError, PermissionError, RuntimeError):
        return
    raise AssertionError("Expected request to fail")


async def browser_checks(url, profile, root):
    from playwright.async_api import async_playwright

    async with async_playwright() as pw:
        browser = await pw.chromium.launch()
        context = await browser.new_context(
            ignore_https_errors=True, viewport={"width": 1340, "height": 830}
        )
        page = await context.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        await page.goto(url)
        await page.screenshot(path=str(root / "login.png"))
        await page.locator("#profile").set_input_files(str(profile))
        await page.locator("#target").select_option("mac-a")
        await page.locator("#agent").select_option("codex")
        await page.locator("#model").select_option("fixture-model")
        await page.locator("#effort").select_option("high")
        await page.locator("#prompt").fill("检查这个界面")
        await page.locator("#attachments").set_input_files(
            {"name": "手机截图.webp", "mimeType": "image/webp", "buffer": PHOTO}
        )
        await page.locator("#delegate").click()
        await (
            page.locator("#output")
            .get_by_text("手机截图.webp", exact=False)
            .first.wait_for(timeout=12000)
        )
        assert (
            "[CLI model=fixture-model effort=high]"
            in await page.locator("#output").inner_text()
        )
        await page.screenshot(path=str(root / "desktop.png"))
        original_id = await page.locator("#jobMeta button").get_attribute("title")
        await page.locator("#fresh").click()
        await page.locator("#model").select_option("fixture-mini")
        assert await page.locator("#effort").input_value() != "high"
        assert not await page.locator('#effort option[value="high"]:enabled').count()
        await page.locator("#jobID").fill(original_id)
        await page.locator("#lookup button").click()
        await page.locator("#jobMeta button").wait_for()
        assert (
            await page.locator("#jobMeta button").get_attribute("title") == original_id
        )
        assert await page.locator("#model").input_value() == "fixture-model"
        assert await page.locator("#effort").input_value() == "high"
        await page.locator('[data-tab="terminal"]').click()
        await page.locator("#command").select_option("verify")
        await page.locator("#launch").click()
        await (
            page.locator("#output")
            .get_by_text("build passed", exact=False)
            .first.wait_for(timeout=12000)
        )
        await page.screenshot(path=str(root / "terminal.png"))
        await page.locator('[data-tab="files"]').click()
        await page.locator("#share").set_input_files(
            {"name": "browser.webp", "mimeType": "image/webp", "buffer": PHOTO}
        )
        await page.get_by_text("browser.webp", exact=True).first.wait_for()
        await page.set_viewport_size({"width": 390, "height": 844})
        await page.screenshot(path=str(root / "mobile-files.png"))
        await page.get_by_role("button", name="发到电脑", exact=True).first.click()
        await (
            page.locator("#temp")
            .get_by_text("browser.webp", exact=True)
            .wait_for(timeout=5000)
        )
        async with page.expect_download() as dl:
            await page.locator("#outbox button").first.click()
        file = await dl.value
        assert (await file.path()).read_bytes() == PHOTO
        await page.locator('[data-tab="agent"]').click()
        await page.locator("#toast").wait_for(state="hidden")
        await page.screenshot(path=str(root / "mobile.png"))
        await page.locator("#target").select_option("mac-b")
        await page.get_by_text("交给 mac-b 处理").wait_for()
        await page.locator("#agent").select_option("codex")
        await page.locator("#model").select_option("fixture-mini")
        await page.locator("#effort").select_option("low")
        await page.locator("#prompt").fill("移动端任务")
        await page.locator("#delegate").click()
        await (
            page.locator("#output")
            .get_by_text("移动端任务")
            .first.wait_for(timeout=10000)
        )
        assert (
            "[CLI model=fixture-mini effort=low]"
            in await page.locator("#output").inner_text()
        )
        await page.locator("#fresh").click()
        await page.locator("#prompt").fill("等待追加，先跑基础检查")
        await page.locator("#delegate").click()
        await (
            page.locator("#output")
            .filter(has_text="正在检查文件")
            .wait_for(timeout=10000)
        )
        await (
            page.locator("#delegate").filter(has_text="追加指令").wait_for(timeout=5000)
        )
        assert (
            await page.locator("#model").is_disabled()
            and await page.locator("#effort").is_disabled()
        )
        active_id = await page.locator("#jobMeta button").get_attribute("title")
        await page.locator("#prompt").fill("请按最新截图调整布局")
        await page.locator("#attachments").set_input_files(
            {"name": "最新截图.webp", "mimeType": "image/webp", "buffer": PHOTO}
        )
        await page.screenshot(path=str(root / "mobile-steer.png"))
        await page.locator("#delegate").click()
        await (
            page.locator("#output")
            .filter(has_text="执行追加指令")
            .wait_for(timeout=12000)
        )
        assert await page.locator("#jobMeta button").get_attribute("title") == active_id
        output = await page.locator("#output").inner_text()
        assert "最新截图.webp" in output and "请按最新截图调整布局" in output, output
        assert output.count("正在检查文件") <= 1 and "PRIVATE_TEST" not in output
        await (
            page.locator("#delegate").filter(has_text="继续对话").wait_for(timeout=5000)
        )
        await page.locator("#fresh").click()
        await page.locator("#agent").select_option("agy")
        await page.locator("#model").select_option("fixture-model")
        await page.locator("#effort").select_option("high")
        assert await page.locator("#effort option").count() == 3
        await page.locator("#prompt").fill("检查手机端的自适应布局")
        await page.locator("#delegate").click()
        await page.locator("#output").filter(has_text="进行中").wait_for(timeout=10000)
        agy_id = await page.locator("#jobMeta button").get_attribute("title")
        await page.locator("#prompt").fill("请同时检查平板端的布局")
        await page.locator("#toast").wait_for(state="hidden")
        await page.screenshot(path=str(root / "mobile-agy.png"))
        await page.locator("#delegate").click()
        await (
            page.locator("#delegate")
            .filter(has_text="继续对话")
            .wait_for(timeout=10000)
        )
        assert await page.locator("#jobMeta button").get_attribute("title") == agy_id
        assert (
            await page.locator("#output").inner_text() == "进行中🌱，已收到补充，完成"
        )
        await page.locator("#fresh").click()
        await page.locator("#agent").select_option("claude")
        await page.locator("#model").select_option("sonnet")
        await page.locator("#effort").select_option("high")
        await page.locator("#prompt").fill("等待追加，先检查页面布局")
        await page.locator("#delegate").click()
        await (
            page.locator("#output")
            .filter(has_text="正在检查页面")
            .wait_for(timeout=10000)
        )
        await page.locator("#priority").wait_for()
        assert await page.locator("#priority").input_value() == "next"
        assert await page.locator("#priority option").count() == 3
        await page.locator("#priority").select_option("later")
        await page.locator("#prompt").fill("再检查平板端的侧栏")
        await page.locator("#toast").wait_for(state="hidden")
        await page.screenshot(path=str(root / "mobile-claude.png"))
        await page.locator("#delegate").click()
        await (
            page.locator("#delegate")
            .filter(has_text="继续对话")
            .wait_for(timeout=10000)
        )
        assert "已收到 later 指令" in await page.locator("#output").inner_text()
        assert not await page.locator("#priority").is_visible()
        assert await page.evaluate("document.documentElement.scrollWidth<=innerWidth")
        assert not errors, errors
        await browser.close()
    print(
        "PASS desktop/mobile WSS, live output, image steering, model and effort, history, command and library"
    )


async def test(root):
    keys = root / "vault"
    initialize(keys, "wss://127.0.0.1:8765/ws", ["mac-a", "mac-b"], ["phone"], True)
    us = load(keys / "server.secret.json")
    assert "peers" not in us and "library" not in us
    runner = web.AppRunner(application(us, root / "library"), access_log=None)
    await runner.setup()
    server = web.TCPSite(runner, "127.0.0.1", 0, ssl_context=server_tls(us))
    await server.start()
    address = "https://127.0.0.1:" + str(runner.addresses[0][1])
    cfg = {}
    for name in ("mac-a", "mac-b", "phone"):
        path = keys / (name + ".secret.json")
        cfg[name] = load(path)
        cfg[name]["url"] = address.replace("https:", "wss:") + "/ws"
        atomic(path, cfg[name])
    exe = root / "codex"
    exe.write_text(
        "#!"
        + sys.executable
        + "\n"
        + inspect.getsource(fake_codex)
        + "\nfake_codex()\n"
    )
    exe.chmod(0o700)
    # Shadow any installed agy so this test never queries a real model catalog.
    placeholder = root / "agy"
    placeholder.write_text(
        "#!" + sys.executable + "\n" + inspect.getsource(fake_agy) + "\nfake_agy()\n"
    )
    placeholder.chmod(0o700)
    claude = root / "claude"
    claude.write_text(
        "#!"
        + sys.executable
        + "\n"
        + inspect.getsource(fake_claude)
        + "\nfake_claude()\n"
    )
    claude.chmod(0o700)
    processes = {}

    async def boot(name):
        work = root / name
        work.mkdir(exist_ok=True)
        (work / ".agent-outbox").mkdir(exist_ok=True)
        state = root / (name + "-state")
        state.mkdir(exist_ok=True)
        atomic(
            state / "commands.json",
            {
                "verify": [sys.executable, "-u", "-c", "print('build passed')"],
                "service": [
                    sys.executable,
                    "-u",
                    "-c",
                    "import time;print('started');time.sleep(24)",
                ],
            },
        )
        processes[name] = await asyncio.create_subprocess_exec(
            sys.executable,
            str(HUB),
            "client",
            str(keys / (name + ".secret.json")),
            str(work),
            "--state",
            str(state),
            env={**os.environ, "PATH": str(root) + os.pathsep + os.environ["PATH"]},
            stdout=asyncio.subprocess.DEVNULL,
        )

    async def halt(name):
        proc = processes.pop(name)
        if proc.returncode is None:
            proc.terminate()
        await proc.wait()

    async def tool_test(online, terminal_id):
        params = StdioServerParameters(
            command=sys.executable,
            args=[str(HUB), "mcp", str(keys / "mac-a.secret.json")],
        )
        async with stdio_client(params) as io, ClientSession(*io) as m:
            await m.initialize()
            tools = {t.name: t for t in (await m.list_tools()).tools}
            assert len(tools) >= 23, tools
            assert {
                "agent_spawn",
                "agent_list",
                "agent_get",
                "agent_steer",
                "agent_wait",
                "agent_stop",
                "agent_resume",
            } <= tools.keys()
            assert {"model", "effort"} <= tools["delegate"].inputSchema[
                "properties"
            ].keys()
            res = await m.call_tool(
                "delegate",
                dict(
                    device="mac-b",
                    agent="codex",
                    model="fixture-model",
                    effort="high",
                    prompt="via mcp",
                ),
            )
            assert not res.isError, res
            job = json.loads(res.content[0].text)
            r = await m.call_tool(
                "wait_job", {"device": "mac-b", "id": job["id"], "seconds": 10}
            )
            assert not r.isError, r
            first = json.loads(r.content[0].text)
            check_selection(first, "fixture-model", "high")
            assert "via mcp" in first["result"]
            follow = await m.call_tool(
                "delegate",
                dict(
                    device="mac-b", agent="codex", prompt="follow up", parent=job["id"]
                ),
            )
            assert not follow.isError, follow
            follow_id = json.loads(follow.content[0].text)["id"]
            r = await m.call_tool(
                "wait_job", {"device": "mac-b", "id": follow_id, "seconds": 10}
            )
            assert not r.isError, r
            resumed = json.loads(r.content[0].text)
            check_selection(resumed, "fixture-model", "high")
            assert resumed["status"]["session"] == first["status"]["session"]

            async def tool(name, expect_error=False, **args):
                res = await m.call_tool(name, dict(device="mac-b", **args))
                assert res.isError == expect_error, (name, res)
                if not expect_error:
                    if name == "agent_list":
                        return res.structuredContent["result"]
                    return json.loads(res.content[0].text)

            async def progress(jid):
                item = await tool("agent_get", id=jid)
                state = item["status"]
                assert state["state"] in ("queued", "running"), item
                if state.get("can_steer") and "正在检查文件" in item["output"]:
                    return item

            await tool("agent_get", expect_error=True, id=terminal_id)
            rows = await tool("agent_list")
            assert all(row["kind"] == "agent" for row in rows), rows
            assert any(row["id"] == follow_id for row in rows), rows
            spawn = dict(
                agent="codex", model="fixture-model", effort="high", prompt="等待追加"
            )
            jid = (await tool("agent_spawn", **spawn))["id"]
            live = await until(lambda: progress(jid))
            state = live["status"]
            turn_id, cursor = state["turn_id"], live["offset"]
            assert state["streaming"] and state["supports_steer"] and turn_id
            assert state["steer_count"] == 0 and live["result"] is None
            assert "PRIVATE_TEST" not in live["output"]
            assert cursor == len(live["output"].encode())
            notices = []

            async def on_progress(progress, total, message):
                notices.append((progress, message))

            watching = await m.call_tool(
                "agent_wait",
                dict(device="mac-b", id=jid, timeout=1),
                progress_callback=on_progress,
            )
            assert not watching.isError, watching
            assert notices == [(cursor, live["output"])], notices
            assert json.loads(watching.content[0].text)["output"] == live["output"]
            idle = await tool("agent_wait", id=jid, timeout=0, offset=cursor)
            assert idle["status"]["state"] == "running" and not idle["output"]
            await tool(
                "agent_resume", expect_error=True, id=jid, prompt="不能续聊运行中的任务"
            )
            await tool(
                "agent_steer",
                expect_error=True,
                id=jid,
                message="过期",
                expected_turn_id="stale",
            )
            await tool(
                "agent_steer",
                expect_error=True,
                id=jid,
                message="模拟拒绝",
                expected_turn_id=turn_id,
            )
            # Restart the WSS client while the standalone supervisor holds the active turn.
            await halt("mac-b")
            await boot("mac-b")
            await until(online)
            back = await tool("agent_get", id=jid, offset=cursor)
            assert back["status"]["can_steer"] and back["status"]["turn_id"] == turn_id
            assert back["status"]["steer_count"] == 0 and not back["output"]
            first_ack = await tool("agent_steer", id=jid, message="再看布局")
            assert first_ack["accepted"] and first_ack["turn_id"] == turn_id

            async def next_delta():
                page = await tool("agent_get", id=jid, offset=cursor)
                return page if "正在检查页面布局" in page["output"] else None

            update = await until(next_delta)
            assert (
                update["status"]["steer_count"] == 1 and update["status"]["can_steer"]
            )
            image = root / "追加参考图.webp"
            image.write_bytes(PHOTO)
            extra = root / "注释.txt"
            extra.write_text("notes")
            remote = await tool("send_file", path=str(extra))
            ack = await tool(
                "agent_steer",
                id=jid,
                message="按新图片检查",
                files=[remote["id"]],
                local_paths=[str(image)],
                expected_turn_id=turn_id,
            )
            assert ack["accepted"] and ack["id"] == jid and ack["turn_id"] == turn_id, (
                ack
            )
            done = await tool("agent_wait", id=jid, timeout=10, offset=cursor)
            check_selection(done, "fixture-model", "high")
            assert not done["status"]["can_steer"]
            assert (
                done["status"]["turn_id"] == turn_id
                and done["status"]["steer_count"] == 2
            )
            assert (
                "再看布局" in done["result"]
                and done["status"]["last_steer"] == "按新图片检查"
            )
            assert "按新图片检查" in done["result"] and remote["path"] in done["result"]
            assert hashlib.sha256(PHOTO).hexdigest() in done["result"]
            whole = await tool("agent_get", id=jid)
            assert live["output"] + done["output"] == whole["output"]
            assert whole["output"].count("正在检查文件") == 1
            assert whole["output"].count("[CLI model=") == 1
            assert "PRIVATE_TEST" not in whole["output"]
            await tool("agent_steer", expect_error=True, id=jid, message="任务已结束")
            next_job = await tool("agent_resume", id=jid, prompt="继续检查")
            assert next_job["id"] != jid
            next_run = await tool("agent_wait", id=next_job["id"], timeout=10)
            check_selection(next_run, "fixture-model", "high")
            assert next_run["status"]["session"] == state["session"]
            assert next_run["status"]["turn_id"] != turn_id
            to_stop = (await tool("agent_spawn", **spawn))["id"]
            await until(lambda: progress(to_stop))
            await tool("agent_stop", id=to_stop)
            stopped = await tool("agent_wait", id=to_stop, timeout=10)
            assert (
                stopped["status"]["state"] == "stopped"
                and not stopped["status"]["can_steer"]
            )
            # One four-byte character straddles the 96,000-byte read boundary.
            large = (await tool("agent_spawn", agent="codex", prompt="跨页"))["id"]
            page1 = await tool("agent_wait", id=large, timeout=10)
            assert page1["more"] and page1["offset"] == 95999
            page2 = await tool("agent_get", id=large, offset=page1["offset"])
            assert not page2["more"] and page2["output"].startswith("🌱")
            assert page1["output"] + page2["output"] == page1["result"]
            assert "priority" in tools["agent_steer"].inputSchema["properties"]
            caps = await tool("capabilities")
            assert set(caps["agents"]["claude"]["steer_priorities"]) == {
                "now",
                "next",
                "later",
            }
            cc = await tool(
                "agent_spawn",
                agent="claude",
                prompt="等待追加检查",
                model="sonnet",
                effort="high",
            )

            async def claude_ready():
                resp = await tool("agent_get", id=cc["id"])
                return (
                    resp if resp["status"].get("can_steer") and resp["output"] else None
                )

            cc_live = await until(claude_ready)
            await tool(
                "agent_steer",
                expect_error=True,
                id=cc["id"],
                message="bad priority",
                priority="invalid",
            )
            cc_ack = await tool(
                "agent_steer",
                id=cc["id"],
                message="先看平板端",
                priority="now",
                expected_turn_id=cc_live["status"]["turn_id"],
            )
            assert cc_ack["id"] == cc["id"] and cc_ack["priority"] == "now"
            cc_done = await tool(
                "agent_wait", id=cc["id"], timeout=10, offset=cc_live["offset"]
            )
            assert (
                cc_done["status"]["state"] == "done"
                and "已收到 now 指令" in cc_done["result"]
            ), cc_done
            print(
                "PASS MCP",
                len(tools),
                "tools, live deltas, steer with files, restart recovery, rejection, resume and stop",
            )

    try:
        await boot("mac-a")
        await boot("mac-b")
        registered = await asyncio.create_subprocess_exec(
            sys.executable,
            str(HUB),
            "register",
            "--state",
            str(root / "mac-b-state"),
            str(keys / "mac-b.secret.json"),
            "custom-check",
            "--",
            sys.executable,
            "--version",
        )
        assert await registered.wait() == 0
        assert load(root / "mac-b-state" / "commands.json")["custom-check"] == [
            sys.executable,
            "--version",
        ]
        async with Remote(cfg["mac-a"]) as a, Remote(cfg["mac-b"]) as b:

            async def online():
                return all(x["online"] for x in await a.request("devices"))

            await until(online)
            bad = Remote(dict(cfg["phone"], password="invalid"))
            await rejected(bad.__aenter__())
            await rejected(a.peer("mac-b", "terminal.start", command="not-registered"))
            await rejected(
                a.peer("mac-b", "file.export", name="../vault/server.secret.json")
            )
            await rejected(
                a.peer("mac-b", "file.put", name="../x", size=3, sha256="0" * 64)
            )
            print("PASS device authentication, path boundaries, registered commands")
            payload = os.urandom(CHUNK * 3 + 42)
            meta = info("source.bin", payload)
            await a.peer("mac-b", "file.put", **meta)
            await a.peer(
                "mac-b", "file.put", **meta, offset=0, data=b64(payload[:CHUNK])
            )
            r = await a.send("mac-b", "source.bin", payload)
            assert Path(r["path"]).read_bytes() == payload
            photo = await b.send("mac-a", "图 1.webp", PHOTO)
            lib = await b.publish("design.webp", PHOTO)
            assert (await a.read_shared(lib["id"]))[1] == PHOTO
            await rejected(a.lib("delete", id=lib["id"]))
            assert PHOTO not in (root / "library" / lib["id"] / "0").read_bytes()
            (root / "mac-a" / ".agent-outbox" / "result.webp").write_bytes(PHOTO)
            assert await b.fetch("mac-a", "result.webp") == PHOTO
            print(
                "PASS both directions, resumable files, encrypted library and output verification"
            )

            async def wait(dev, remote, jid):
                result = await remote.peer(dev, "job.read", id=jid)
                return (
                    result
                    if result["status"]["state"]
                    not in ("running", "queued", "stopping")
                    else None
                )

            caps = (await b.peer("mac-a", "catalog"))["agents"]["codex"]
            assert caps["model_efforts"]["fixture-model"] == ["low", "high"], caps
            assert caps["model_efforts"]["fixture-mini"] == ["low"], caps
            assert caps["model_defaults"]["fixture-model"] == "low", caps
            for level in ("high", "bogus"):
                await rejected(
                    b.peer(
                        "mac-a",
                        "agent.start",
                        agent="codex",
                        model="fixture-mini",
                        effort=level,
                        prompt="unsupported setting",
                    )
                )
            assert not await b.peer("mac-a", "job.list")
            agent = await b.peer(
                "mac-a",
                "agent.start",
                agent="codex",
                model="fixture-model",
                effort="high",
                prompt="vision test",
                files=[photo["id"]],
            )
            answer = await until(lambda: wait("mac-a", b, agent["id"]))
            check_selection(answer, "fixture-model", "high")
            assert (
                photo["path"] in answer["result"]
                and photo["sha256"] in answer["result"]
            ), answer
            second = await b.peer(
                "mac-a", "agent.start", agent="codex", parent=agent["id"], prompt="next"
            )
            nextres = await until(lambda: wait("mac-a", b, second["id"]))
            check_selection(nextres, "fixture-model", "high")
            assert nextres["status"]["session"] == answer["status"]["session"]
            for settings, model, effort in [
                ({"model": None, "effort": None}, "fixture-model", "high"),
                ({"effort": "low"}, "fixture-model", "low"),
                ({"model": "fixture-mini"}, "fixture-mini", ""),
                ({"model": "", "effort": ""}, "", ""),
            ]:
                changed = await b.peer(
                    "mac-a",
                    "agent.start",
                    agent="codex",
                    parent=second["id"],
                    prompt="adjust settings",
                    **settings,
                )
                result = await until(lambda: wait("mac-a", b, changed["id"]))
                check_selection(result, model, effort)
            print(
                "PASS image attachments, model-specific validation, CLI overrides and resume defaults"
            )
            service = await a.peer("mac-b", "terminal.start", command="service")
            build = await a.peer("mac-b", "terminal.start", command="verify")
            assert service["id"] != build["id"]
            res = await until(lambda: wait("mac-b", a, build["id"]))
            assert res["output"] == "build passed\n", res
            await halt("mac-b")
            await boot("mac-b")
            await until(online)
            state = await a.peer("mac-b", "job.read", id=service["id"])
            assert (
                state["status"]["state"] == "running" and "started" in state["output"]
            ), state
            await a.peer("mac-b", "job.stop", id=service["id"])
            assert (await until(lambda: wait("mac-b", a, service["id"])))["status"][
                "state"
            ] == "stopped"
            await tool_test(online, service["id"])
            print(
                "PASS concurrent terminal jobs, survives client restart, logs reattached and process stopped"
            )
            if "--browser" in sys.argv:
                dest = Path(os.environ.get("HUB_TEST_SCREENSHOTS", str(root)))
                dest.mkdir(exist_ok=True, parents=True)
                (root / "mac-b" / "steer").touch()
                await browser_checks(address, keys / "phone.secret.json", dest)
    finally:
        for name in list(processes):
            await halt(name)
        await runner.cleanup()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as root:
        asyncio.run(asyncio.wait_for(test(Path(root)), 150))
