# /// script
# requires-python = ">=3.12"
# dependencies = ["aiohttp==3.14.5","psutil==7.2.2","pillow==13.0.0"]
# ///
"""Offline ACP integration tests. Only the fake agy executable runs."""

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
from agy_acp import catalog
from effort import resolve
from storage import b64, info

IMAGE = base64.b64decode("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA")


def fake_agy():
    import json
    from pathlib import Path
    import signal
    import sys
    import time

    signal.alarm(25)
    if "--version" in sys.argv:
        print("1.5.30-fixture")
        return
    if "--help" in sys.argv:
        print("agy acp --stdio", file=sys.stderr)
        return
    if "models" in sys.argv:
        print("fixture-model-low\tFixture (Low)\nfixture-model-high\tFixture (High)")
        return
    assert sys.argv[1] == "acp"
    Path("flags").write_text(json.dumps(sys.argv[1:]))
    sid = "fixture-acp-session"
    active = None
    state = {"model": "other", "thought_level": "low"}

    def options():
        return [
            dict(
                id=key,
                category=key,
                name=key,
                type="select",
                currentValue=state[key],
                options=[dict(value=v, name=v) for v in values],
            )
            for key, values in (
                ("model", ["other", "fixture-model"]),
                (
                    "thought_level",
                    ["low"] if state["model"] == "other" else ["low", "high"],
                ),
            )
        ]

    def send(**fields):
        print(json.dumps({"jsonrpc": "2.0", **fields}), flush=True)

    def chunk(text, kind="agent_message_chunk", session=sid):
        update = dict(sessionUpdate=kind, content=dict(type="text", text=text))
        send(method="session/update", params=dict(sessionId=session, update=update))

    for line in sys.stdin:
        req = json.loads(line)
        assert req["jsonrpc"] == "2.0"
        method = req.get("method")
        p = req.get("params", {})
        with Path("requests").open("a") as f:
            print(line.strip(), file=f)
        if method == "initialize":
            assert p["protocolVersion"] == 1
            caps = dict(loadSession=True, promptCapabilities=dict(image=True))
            send(id=req["id"], result=dict(protocolVersion=1, agentCapabilities=caps))
        elif method in ("session/new", "session/load"):
            assert Path(p["cwd"]).resolve() == Path.cwd()
            if method == "session/load":
                assert p["sessionId"] == sid
                chunk("old history")
                send(id=req["id"], result=dict(configOptions=options()))
            else:
                send(id=req["id"], result=dict(sessionId=sid, configOptions=options()))
        elif method == "session/set_config_option":
            assert p["sessionId"] == sid and p["configId"] in state
            if Path("reject").exists():
                send(
                    id=req["id"],
                    error=dict(code=-32602, message="configuration rejected"),
                )
            else:
                state[p["configId"]] = p["value"]
                send(id=req["id"], result=dict(configOptions=options()))
        elif method == "session/prompt":
            assert p["sessionId"] == sid
            if Path("permission").exists():
                send(
                    id=899,
                    method="session/request_permission",
                    params=dict(
                        sessionId=sid,
                        toolCall=dict(toolCallId="mock", title="fixture"),
                        options=[dict(optionId="yes", kind="allow_once", name="Allow")],
                    ),
                )
                answer = json.loads(sys.stdin.readline())
                assert answer["id"] == 899
                assert answer["result"]["outcome"]["outcome"] == "cancelled"
            if active is not None:
                assert req["id"] != active
                # Either prompt can finish first. Keep the other request open
                # until the controller confirms that the job is still active.
                first, last = req["id"], active
                if Path("deferred").exists():
                    first, last = last, first
                send(id=first, result=dict(stopReason="end_turn"))
                chunk("，已收到补充")
                while Path("hold").exists():
                    time.sleep(0.02)
                chunk("，完成")
                send(id=last, result=dict(stopReason="end_turn"))
                continue
            chunk("wrong session", session="other-session")
            chunk("hidden", kind="agent_thought_chunk")
            chunk("user echo", kind="user_message_chunk")
            chunk("进行中🌱")
            if Path("cancel").exists() or Path("steer").exists():
                active = req["id"]
                continue
            while Path("hold").exists():
                time.sleep(0.02)
            if Path("truncated").exists():
                return
            chunk("，完成")
            send(id=req["id"], result=dict(stopReason="end_turn"))
        elif method == "session/cancel":
            assert p["sessionId"] == sid
            send(id=active, result=dict(stopReason="cancelled"))
        elif "id" in req:
            send(id=req["id"], error=dict(code=-32601, message="unknown method"))


class AgyTests(unittest.IsolatedAsyncioTestCase):
    def test_model_catalog(self):
        entry = catalog(
            "fixture-model-high\tFixture (High)\nfixture-model-low\tFixture (Low)\nother\tOther"
        )
        self.assertEqual(entry["models"], ["fixture-model", "other"])
        self.assertEqual(
            entry["model_efforts"], {"fixture-model": ["low", "high"], "other": []}
        )
        self.assertEqual(
            resolve("agy", entry, {"model": "fixture-model-high"}),
            ("fixture-model", "high"),
        )
        with self.assertRaises(ValueError):
            resolve("agy", entry, {"model": "fixture-model-high", "effort": "low"})

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.enterContext(
            patch.dict(os.environ, HOME=temp.name, PATH=f"{root}:/usr/bin:/bin")
        )
        self.project = root / "project"
        self.project.mkdir()
        exe = root / "agy"
        exe.write_text(
            f"#!{sys.executable}\n" + inspect.getsource(fake_agy) + "\nfake_agy()\n"
        )
        exe.chmod(0o700)
        client = dict(
            executable=str(exe),
            streaming=True,
            supports_steer=True,
            models=["fixture-model"],
            efforts=["low", "high"],
        )
        self.machine = Workstation(
            "laptop", self.project, root / "state", {"agy": client}
        )

    async def asyncTearDown(self):
        (self.project / "hold").unlink(missing_ok=True)
        for st in await self.call("agent.list"):
            if st["state"] in ("running", "queued"):
                await self.call("agent.stop", id=st["id"])
        for p in self.machine.children:
            await asyncio.to_thread(p.wait, 10)

    async def call(self, action, **params):
        return await self.machine.route("test", action, params)

    async def spawn(self, **kwargs):
        task = await self.call(
            "agent.start",
            agent="agy",
            model="fixture-model",
            effort="high",
            prompt="检查截图",
            **kwargs,
        )
        return task["id"]

    async def read(self, jid, expected, offset=0):
        async with asyncio.timeout(10):
            while True:
                page = await self.call("agent.get", id=jid, offset=offset)
                state = page["status"]["state"]
                if state == expected and (state != "running" or page["output"]):
                    return page
                self.assertIn(state, ("queued", "running", "stopping"), page)
                await asyncio.sleep(0.04)

    def records(self, method):
        entries = (self.project / "requests").read_text().splitlines()
        return [
            r["params"] for r in map(json.loads, entries) if r.get("method") == method
        ]

    async def test_stream_image_settings_and_resume(self):
        hold = self.project / "hold"
        hold.touch()
        rec = (
            await self.call(
                "file.put", **info("图片.webp", IMAGE), offset=0, data=b64(IMAGE)
            )
        )["receipt"]
        jid = await self.spawn(files=[rec["id"]])
        live = await self.read(jid, "running")
        self.assertEqual(live["status"]["transport"], "acp")
        self.assertTrue(live["status"]["streaming"])
        self.assertTrue(live["status"]["can_steer"])
        self.assertIsNone(live["result"])
        self.assertEqual(live["output"], "进行中🌱")
        self.assertEqual(live["offset"], len(live["output"].encode()))
        self.assertEqual(len(self.records("session/prompt")), 1)
        blocks = self.records("session/prompt")[0]["prompt"]
        text = "".join(b["text"] for b in blocks if b["type"] == "text")
        self.assertIn(rec["path"], text)
        self.assertIn("检查截图", text)
        (picture,) = [b for b in blocks if b["type"] == "image"]
        self.assertEqual(picture["mimeType"], "image/webp")
        self.assertEqual(base64.b64decode(picture["data"], validate=True), IMAGE)
        selected = {
            r["configId"]: r["value"] for r in self.records("session/set_config_option")
        }
        self.assertEqual(selected, dict(model="fixture-model", thought_level="high"))
        hold.unlink()
        done = await self.read(jid, "done", live["offset"])
        self.assertEqual(done["output"], "，完成")
        self.assertEqual(done["result"], "进行中🌱，完成")
        sid = done["status"]["session"]
        self.assertEqual(sid, "fixture-acp-session")

        nxt = await self.call("agent.start", parent=jid, prompt="继续")
        self.assertNotEqual(nxt["id"], jid)
        second = await self.read(nxt["id"], "done")
        self.assertEqual(second["status"]["session"], sid)
        self.assertEqual(second["output"], done["result"])
        self.assertEqual(second["result"], done["result"])
        self.assertEqual(len(self.records("session/new")), 1)
        self.assertEqual(self.records("session/load")[0]["sessionId"], sid)
        self.assertEqual(len(self.records("session/prompt")), 2)

    async def test_native_steer(self):
        await self.steer("confirmed")

    async def test_deferred_confirmation(self):
        (self.project / "deferred").touch()
        await self.steer("sent")

    async def steer(self, delivery):
        (self.project / "steer").touch()
        hold = self.project / "hold"
        hold.touch()
        jid = await self.spawn()
        live = await self.read(jid, "running")
        turn = live["status"]["turn_id"]
        self.assertTrue(turn and live["status"]["can_steer"])
        with self.assertRaises(ValueError):
            await self.call(
                "agent.steer", id=jid, message="不应发送", expected_turn_id="stale"
            )
        self.assertEqual(len(self.records("session/prompt")), 1)
        rec = (
            await self.call(
                "file.put", **info("补充.webp", IMAGE), offset=0, data=b64(IMAGE)
            )
        )["receipt"]
        ack = await self.call(
            "agent.steer",
            id=jid,
            message="补充要求",
            expected_turn_id=turn,
            files=[rec["id"]],
        )
        self.assertTrue(ack["accepted"])
        self.assertEqual(ack["delivery"], delivery)
        self.assertEqual((ack["id"], ack["turn_id"]), (jid, turn))
        part = await self.read(jid, "running", live["offset"])
        self.assertEqual(part["status"]["last_steer_delivery"], delivery)
        self.assertIsNone(part["result"])
        self.assertEqual(part["output"], "，已收到补充")
        first, second = self.records("session/prompt")
        self.assertEqual(second["sessionId"], first["sessionId"])
        text = "".join(b["text"] for b in second["prompt"] if b["type"] == "text")
        self.assertIn("补充要求", text)
        self.assertIn(rec["path"], text)
        self.assertTrue(any(b.get("data") == b64(IMAGE) for b in second["prompt"]))
        hold.unlink()
        done = await self.read(jid, "done")
        self.assertEqual(done["output"], "进行中🌱，已收到补充，完成")
        self.assertEqual(done["status"]["turn_id"], turn)
        self.assertEqual(done["status"]["steer_count"], 1)
        self.assertEqual(done["status"]["last_steer_delivery"], "confirmed")
        self.assertFalse(done["status"]["can_steer"])
        with self.assertRaises(ValueError):
            await self.call(
                "agent.steer", id=jid, message="已结束", expected_turn_id=turn
            )
        self.assertEqual(len(await self.call("agent.list")), 1)

    async def test_cancel(self):
        (self.project / "cancel").touch()
        jid = await self.spawn()
        await self.read(jid, "running")
        await self.call("agent.stop", id=jid)
        stopped = await self.read(jid, "stopped")
        self.assertIsNone(stopped["result"])
        self.assertEqual(
            self.records("session/cancel")[0]["sessionId"], "fixture-acp-session"
        )

    async def test_remote_cannot_enable_local_full_access(self):
        (self.project / "permission").touch()
        done = await self.read(await self.spawn(full_access=True), "done")
        self.assertTrue(done["status"]["permission_denied"])
        flags = json.loads((self.project / "flags").read_text())
        self.assertNotIn("--dangerously-skip-permissions", flags)

    async def test_configuration_error_blocks_prompt(self):
        (self.project / "reject").touch()
        failed = await self.read(await self.spawn(), "failed")
        self.assertIsNone(failed["result"])
        self.assertTrue(self.records("session/set_config_option"))
        self.assertFalse(self.records("session/prompt"))

    async def test_truncated_stream(self):
        (self.project / "truncated").touch()
        failed = await self.read(await self.spawn(), "failed")
        self.assertIn("进行中🌱", failed["output"])
        self.assertIsNone(failed["result"])


if __name__ == "__main__":
    unittest.main()
