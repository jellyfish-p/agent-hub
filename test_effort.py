# /// script
# requires-python = ">=3.12"
# dependencies = ["aiohttp==3.14.5","psutil==7.2.2","pillow==13.0.0"]
# ///
"""Offline checks for model selection, CLI options and local request bodies."""

import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from aiohttp import web
from aiohttp.test_utils import TestServer

from effort import (
    claude_options,
    codex_options,
    ollama_details,
    opencode_options,
    resolve,
)
from jobs import Workstation, execute, invocation
from storage import atomic, load


def spec(agent, model, effort="", **extra):
    return dict(
        agent=agent,
        model=model,
        effort=effort,
        executable=agent,
        cwd=".",
        session="previous",
        images=[],
        prompt="hello",
        **extra,
    )


class EffortTests(unittest.IsolatedAsyncioTestCase):
    def test_codex_catalog(self):
        caps = codex_options(
            {
                "models": [
                    {"slug": "hidden", "visibility": "hide"},
                    {
                        "slug": "a",
                        "supported_reasoning_levels": [{"effort": "low"}, "high"],
                        "default_reasoning_level": "low",
                    },
                    {"slug": "b", "supported_reasoning_levels": []},
                ]
            }
        )
        self.assertEqual(caps["models"], ["a", "b"])
        self.assertEqual(caps["model_defaults"], {"a": "low"})
        self.assertEqual(resolve("codex", caps, {"model": "a"}), ("a", ""))
        with self.assertRaisesRegex(ValueError, "Unsupported effort"):
            resolve("codex", caps, {"model": "b", "effort": "high"})
        for bad in ({"effort": ["low"]}, {"model": "--help"}, {"effort": "high\n"}):
            with self.assertRaisesRegex(ValueError, "Invalid"):
                resolve("codex", caps, bad)

    async def test_device_defaults(self):
        with tempfile.TemporaryDirectory() as home:
            root = Path(home)
            machine = Workstation(
                "demo",
                root,
                root / "state",
                {
                    "codex": dict(
                        executable="/private/bin/codex", efforts=["low", "high"]
                    ),
                },
            )
            prefs = machine.root / "agent-defaults.json"
            atomic(
                prefs, {"codex": {"model": "a", "effort": "high", "extra": "private"}}
            )
            entry = (await machine.route("demo", "catalog", {}))["agents"]["codex"]
            self.assertNotIn("private", json.dumps(entry))

            def choice(args, parent=None):
                return resolve("codex", entry, args, parent)

            self.assertEqual(choice({}), ("a", "high"))
            self.assertEqual(choice({"model": "b"}), ("b", ""))
            self.assertEqual(choice({"effort": ""}), ("a", ""))
            self.assertEqual(choice({"effort": "low"}), ("a", "low"))
            self.assertEqual(
                choice({"model": None}, {"model": "b", "effort": "low"}), ("b", "low")
            )
            self.assertEqual(choice({"model": "", "effort": ""}), ("", ""))
            # An edited preset is picked up on the very next dispatch.
            atomic(prefs, {"codex": {"model": "b", "effort": "low"}})
            with patch("jobs.subprocess.Popen"):
                job = machine.start("demo", "agent", agent="codex", prompt="job")
            saved = load(machine.jobs / job["id"] / "spec")
            for source in (job, saved):
                self.assertEqual((source["model"], source["effort"]), ("b", "low"))

    async def test_claude(self):
        help_text = (
            "--effort <level> (choices: low, medium, high, xhigh, max)\n  --model <id>"
        )
        entry = claude_options(
            help_text, ["opus", "claude-sonnet-4-6", "claude-haiku-4-5"]
        )
        self.assertEqual(claude_options("--model <id>", [])["efforts"], [])
        self.assertNotIn("xhigh", entry["model_efforts"]["claude-sonnet-4-6"])
        self.assertEqual(entry["model_efforts"]["claude-haiku-4-5"], [])
        with self.assertRaisesRegex(ValueError, "Unsupported effort"):
            resolve("claude", entry, {"model": "claude-opus-4-6", "effort": "xhigh"})
        model, effort = resolve("claude", entry, {"model": "opus", "effort": "high"})
        with (
            tempfile.TemporaryDirectory() as home,
            patch.dict(os.environ, CLAUDE_CODE_EFFORT_LEVEL="low"),
        ):
            root = Path(home)
            exe = root / "claude"
            exe.write_text("""#!/usr/bin/env python3
import os, sys, json
args = sys.argv
def flag(k): return args[args.index(k) + 1]
assert sys.stdin.read() == "hello"
print(json.dumps({"result": flag('--model')+' '+flag('--effort')+' '+os.environ['CLAUDE_CODE_EFFORT_LEVEL'], "session_id": flag('--resume')}))
""")
            exe.chmod(0o700)
            request = spec("claude", model, effort)
            request["executable"] = str(exe)
            self.assertEqual(
                await execute(root, request, {}), ("opus high high", "previous")
            )
            self.assertEqual(os.environ["CLAUDE_CODE_EFFORT_LEVEL"], "low")

    def test_opencode_and_gemini(self):
        for help_text, expected in [
            ("", ["--model", "p/m#deep"]),
            ("--variant", ["--variant", "deep", "--model", "p/m"]),
        ]:
            entry = opencode_options(["p/m#deep", "p/m#fast"], help_text)
            self.assertEqual(entry["models"], ["p/m"])
            self.assertEqual(entry["model_efforts"]["p/m"], ["deep", "fast"])
            request = spec(
                "opencode", "p/m", "deep", variant_mode=entry["variant_mode"]
            )
            request["session"] = None
            self.assertEqual(
                invocation(request)[0],
                ["opencode", "run", "--format", "json", *expected],
            )
            with self.assertRaises(ValueError):
                resolve("opencode", entry, {"effort": "deep"})
        self.assertEqual(
            invocation(spec("gemini", "gemini-model"))[0][-2:],
            ["--model", "gemini-model"],
        )
        with self.assertRaisesRegex(ValueError, "Unsupported effort"):
            resolve("gemini", {}, {"effort": "high"})

    async def test_ollama(self):
        import aiohttp

        details = {
            "switch": {"thinking": {"values": [True, False], "default": False}},
            "named": {"thinking": {"values": ["low", "high"], "default": "low"}},
            "never": {"thinking": {"values": [False]}},
            "unknown": {"capabilities": ["thinking"]},
        }

        async def show(request):
            return web.json_response(details[(await request.json())["model"]])

        received = []

        async def chat(request):
            received.append(await request.json())
            return web.json_response({"message": {"content": "OK"}})

        app = web.Application()
        app.router.add_post("/api/show", show)
        app.router.add_post("/api/chat", chat)
        async with TestServer(app) as server, aiohttp.ClientSession() as session:
            url = str(server.make_url("")).rstrip("/")
            caps = await ollama_details(session, url, list(details))
            self.assertEqual(caps["model_defaults"], {"switch": "off", "named": "low"})
            self.assertEqual(caps["model_efforts"]["never"], [])
            self.assertEqual(caps["model_efforts"]["unknown"], [])
            with (
                tempfile.TemporaryDirectory() as home,
                patch("jobs.OLLAMA", url),
                patch("jobs.subprocess.Popen"),
            ):
                root = Path(home)
                machine = Workstation(
                    "demo",
                    root,
                    root / "state",
                    {"ollama": dict(executable=None, models=list(details), **caps)},
                )
                for model, effort in [
                    ("switch", "off"),
                    ("named", "high"),
                    ("never", ""),
                ]:
                    job = machine.start(
                        "demo",
                        "agent",
                        agent="ollama",
                        model=model,
                        effort=effort,
                        prompt="job",
                    )
                    await execute(root, load(machine.jobs / job["id"] / "spec"), {})
            self.assertIs(received[0]["think"], False)
            self.assertEqual(received[1]["think"], "high")
            self.assertNotIn("think", received[2])


if __name__ == "__main__":
    unittest.main()
