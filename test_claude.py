# /// script
# requires-python = ">=3.12"
# dependencies = ["aiohttp==3.14.5","psutil==7.2.2","pillow==13.0.0"]
# ///
"""Isolated Workstation tests with a scripted bidirectional Claude Code CLI."""

import asyncio
import base64
import inspect
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from jobs import Workstation
from storage import b64, info

IMAGE = base64.b64decode("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA")


def fake_claude():
    """Copy this function to a temporary executable. No installed CLI is needed."""
    import json
    from pathlib import Path
    import signal
    import sys
    import time
    import uuid

    signal.alarm(25)
    args = sys.argv[1:]
    if "--version" in args:
        print("2.1.300 (Claude Code)")
        return
    if "--help" in args:
        print("--input-format stream-json --output-format stream-json --verbose")
        print("--replay-user-messages --include-partial-messages")
        print("--effort <level> (choices: low, medium, high, xhigh, max)")
        return

    def flag(name):
        return args[args.index(name) + 1]

    assert "-p" in args and flag("--output-format") == "stream-json"
    assert "--include-partial-messages" in args and "--verbose" in args
    Path("claude-flags").write_text(json.dumps(args))
    sid = flag("--resume") if "--resume" in args else str(uuid.uuid4())

    def emit(**fields):
        print(
            json.dumps(dict(session_id=sid, **fields), ensure_ascii=False), flush=True
        )

    def delta(text, kind="text_delta", parent=None):
        emit(
            type="stream_event",
            parent_tool_use_id=parent,
            event=dict(
                type="content_block_delta", index=0, delta=dict(type=kind, text=text)
            ),
        )

    def end(answer, interrupted=False, **fields):
        emit(
            type="result",
            subtype="success",
            is_error=False,
            stop_reason=None if interrupted else "end_turn",
            result=answer,
            num_turns=1,
            uuid=str(uuid.uuid4()),
            **fields,
        )

    def echo(req):
        emit(
            type="user",
            isReplay=True,
            uuid=req["uuid"],
            parent_tool_use_id=None,
            message=req["message"],
        )

    emit(type="system", subtype="init", uuid=str(uuid.uuid4()))
    if "--input-format" not in args:
        # A legacy client that can stream output, but reads plaintext until EOF.
        text = sys.stdin.read()
        delta(text)
        end(text)
        return
    assert flag("--input-format") == "stream-json"
    assert "--replay-user-messages" in args
    partial = "正在检查页面。"
    for index, line in enumerate(sys.stdin):
        req = json.loads(line)
        if req["type"] == "control_request":
            return
        assert req["type"] == "user" and req["message"]["role"] == "user"
        assert req["uuid"]
        blocks = req["message"]["content"]
        text = "".join(b["text"] for b in blocks if b["type"] == "text")
        with Path("claude-input").open("a") as f:
            print(line.strip(), file=f)
        if index == 0:
            first_uuid = req["uuid"]
            echo(req)
            delta("secret", "thinking_delta")
            delta("nested", parent="ignored")
            if not text.startswith("等待追加"):
                delta(text)
                end(text)
                return
            delta(partial)
            continue

        priority = req.get("priority", "next")
        early = Path("early-replay").exists()
        if early:
            echo(req)
        if priority in ("later", "now"):
            # A result for the original message may precede the replay of
            # the pending follow-up, especially on interruption.
            end(partial, interrupted=priority == "now")
            time.sleep(0.55 if priority == "later" else 0.12)
        batch = Path("claude-batch").exists()
        if not batch and not early:
            echo(req)
        final = f"已收到 {priority} 指令：{text}"
        delta(final)
        if batch:
            # The result can acknowledge a batch without separate user replays.
            end(final, user_message_uuids=[first_uuid, req["uuid"]])
        else:
            end(final)
        return


class ClaudeTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.enterContext(
            patch.dict(os.environ, HOME=temp.name, PATH=f"{root}:/usr/bin:/bin")
        )
        self.project = root / "project"
        self.project.mkdir()
        exe = root / "claude"
        exe.write_text(
            f"#!{sys.executable}\n"
            + inspect.getsource(fake_claude)
            + "\nfake_claude()\n"
        )
        exe.chmod(0o700)
        self.entry = dict(
            executable=str(exe),
            version="2.1.300",
            models=["sonnet"],
            efforts=["high"],
            streaming=True,
            supports_steer=True,
            steer_priorities=["next", "now", "later"],
        )
        self.machine = Workstation(
            "tz", self.project, root / "state", {"claude": self.entry}
        )

    async def asyncTearDown(self):
        for st in await self.call("agent.list"):
            if st["state"] in ("running", "queued"):
                await self.call("agent.stop", id=st["id"])
        for proc in self.machine.children:
            await asyncio.to_thread(proc.wait, 10)

    async def call(self, action, **params):
        return await self.machine.route("mac-a", action, params)

    async def start(self, **params):
        job = await self.call(
            "agent.start",
            agent="claude",
            model="sonnet",
            effort="high",
            prompt="等待追加，请先检查页面",
            **params,
        )
        return job["id"]

    async def read(self, jid, expected, offset=0):
        async with asyncio.timeout(10):
            while True:
                page = await self.call("agent.get", id=jid, offset=offset)
                state = page["status"]["state"]
                if state == expected and (state != "running" or page["output"]):
                    return page
                self.assertIn(state, ("running", "queued", "stopping"), page)
                await asyncio.sleep(0.04)

    def inputs(self):
        return [
            json.loads(line)
            for line in (self.project / "claude-input").read_text().splitlines()
        ]

    async def priority_case(self, priority=None):
        rec = (
            await self.call(
                "file.put", **info("截图.webp", IMAGE), offset=0, data=b64(IMAGE)
            )
        )["receipt"]
        jid = await self.start(files=[rec["id"]])
        live = await self.read(jid, "running")
        self.assertEqual(live["output"], "正在检查页面。")
        self.assertEqual(live["offset"], len(live["output"].encode()))
        self.assertIsNone(live["result"])
        self.assertTrue(live["status"]["can_steer"])
        tid = live["status"]["turn_id"]
        self.assertTrue(tid)
        kwargs = {} if priority is None else {"priority": priority}
        expected = priority or "next"
        ack = await self.call(
            "agent.steer",
            id=jid,
            expected_turn_id=tid,
            message="请检查新截图",
            files=[rec["id"]],
            **kwargs,
        )
        self.assertTrue(ack["accepted"])
        self.assertIn(ack["delivery"], ("sent", "confirmed"))
        self.assertEqual((ack["id"], ack["turn_id"]), (jid, tid))
        done = await self.read(jid, "done", live["offset"])
        st = done["status"]
        self.assertEqual(st["steer_count"], 1)
        self.assertEqual(st["last_steer_priority"], expected)
        self.assertEqual(st["last_steer_delivery"], "confirmed")
        self.assertFalse(st["can_steer"])
        first, second = self.inputs()
        self.assertNotEqual(first["uuid"], second["uuid"])
        self.assertEqual(second.get("priority", "next"), expected)
        for req in (first, second):
            blocks = req["message"]["content"]
            self.assertIn(
                rec["path"], "".join(b["text"] for b in blocks if b["type"] == "text")
            )
            (picture,) = [b["source"] for b in blocks if b["type"] == "image"]
            self.assertEqual(picture["type"], "base64")
            self.assertEqual(picture["media_type"], "image/webp")
            self.assertEqual(base64.b64decode(picture["data"], validate=True), IMAGE)
        whole = await self.call("agent.get", id=jid)
        self.assertEqual(whole["output"], live["output"] + done["output"])
        self.assertEqual(whole["output"].count("正在检查页面。"), 1)
        self.assertEqual(whole["output"].count("已收到"), 1)
        self.assertIn(f"已收到 {expected} 指令：请检查新截图", done["result"])
        self.assertNotIn("secret", whole["output"])
        self.assertNotIn("nested", whole["output"])
        with self.assertRaises(ValueError):
            await self.call("agent.steer", id=jid, message="too late")

    async def test_next_default(self):
        await self.priority_case()

    async def test_batched_result(self):
        (self.project / "claude-batch").touch()
        await self.priority_case("next")

    async def test_now(self):
        await self.priority_case("now")

    async def test_later(self):
        await self.priority_case("later")

    async def test_later_with_early_ack(self):
        (self.project / "early-replay").touch()
        await self.priority_case("later")

    async def test_reject_invalid_or_stale_steer_and_cancel(self):
        jid = await self.start()
        live = await self.read(jid, "running")
        for bad in [
            {"priority": "invalid"},
            {"expected_turn_id": "stale"},
            {"priority": 123},
        ]:
            with self.assertRaises(ValueError):
                await self.call("agent.steer", id=jid, message="不应发送", **bad)
        self.assertEqual(len(self.inputs()), 1)
        await self.call("agent.stop", id=jid)
        stopped = await self.read(jid, "stopped")
        self.assertEqual(stopped["output"], live["output"])
        self.assertIsNone(stopped["result"])
        self.assertFalse(stopped["status"]["can_steer"])

    async def test_legacy_cli(self):
        self.entry.update(supports_steer=False, steer_priorities=[])
        jid = await self.start()
        answer = await self.read(jid, "done")
        self.assertEqual(answer["result"], "等待追加，请先检查页面")
        self.assertFalse(answer["status"]["can_steer"])
        with self.assertRaises(ValueError):
            await self.call("agent.steer", id=jid, priority="later", message="不应发送")

    async def test_limited_priority_client(self):
        self.entry["steer_priorities"] = ["next"]
        jid = await self.start()
        page = await self.read(jid, "running")
        self.assertEqual(page["status"]["steer_priorities"], ["next"])
        with self.assertRaises(ValueError):
            await self.call("agent.steer", id=jid, priority="now", message="不应发送")
        self.assertEqual(len(self.inputs()), 1)
        await self.call("agent.steer", id=jid, message="继续检查")
        finished = await self.read(jid, "done")
        self.assertIn("已收到 next 指令", finished["result"])

    async def test_resume(self):
        first = await self.call(
            "agent.start",
            agent="claude",
            prompt="初始指令",
            model="sonnet",
            effort="high",
        )
        done = await self.read(first["id"], "done")
        nxt = await self.call("agent.start", parent=first["id"], prompt="继续")
        follow = await self.read(nxt["id"], "done")
        self.assertEqual(follow["result"], "继续")
        self.assertEqual(done["status"]["session"], follow["status"]["session"])
        flags = json.loads((self.project / "claude-flags").read_text())
        self.assertEqual(flags[flags.index("--resume") + 1], done["status"]["session"])
        self.assertEqual(flags[flags.index("--model") + 1], "sonnet")
        self.assertEqual(flags[flags.index("--effort") + 1], "high")


if __name__ == "__main__":
    unittest.main()
