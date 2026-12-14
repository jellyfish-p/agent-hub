# /// script
# requires-python = ">=3.12"
# dependencies = ["aiohttp==3.14.5"]
# ///
"""Offline stream tests using genuine child pipes and a loopback Ollama fixture."""

import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

from aiohttp import web
from aiohttp.test_utils import TestServer

from live_clients import stream, streaming_supported

FAKE = """
import os, sys, time
from pathlib import Path
before, after, *args = sys.argv[1:]
assert sys.stdin.read() == 'test input'
assert args[args.index('--model') + 1] == 'sample'
if '--format' in args:
    assert args[args.index('--format') + 1] == 'json'
    assert '--variant' in args and '--session' in args
else:
    assert args[args.index('--output-format') + 1] == 'stream-json'
    assert '--resume' in args
    if '-p' in args:
        assert '--verbose' in args and '--include-partial-messages' in args
        assert args[args.index('--effort') + 1] == os.environ['CLAUDE_CODE_EFFORT_LEVEL'] == 'high'
print(before, flush=True)
while not Path('release').exists():
    time.sleep(0.01)
print(after, flush=True)
"""


def lines(*events):
    return "\n".join(json.dumps(obj) for obj in events)


def delta(kind, text):
    return {
        "type": "stream_event",
        "event": {"type": "content_block_delta", "delta": {"type": kind, "text": text}},
    }


class LiveTests(unittest.IsolatedAsyncioTestCase):
    def test_capabilities(self):
        self.assertTrue(
            streaming_supported(
                "claude", "--output-format stream-json --include-partial-messages"
            )
        )
        self.assertFalse(streaming_supported("claude", "--output-format stream-json"))
        self.assertTrue(
            streaming_supported("gemini", "--output-format json stream-json")
        )
        self.assertTrue(streaming_supported("opencode", "--format [json,default]"))
        self.assertTrue(streaming_supported("ollama", ""))
        for agent in ("gemini", "claude", "opencode", "codex"):
            self.assertFalse(streaming_supported(agent, ""))

    async def run_cli(self, agent, before, after, expected, answer, cancel=False):
        with tempfile.TemporaryDirectory() as temp:
            env = dict(os.environ, CLAUDE_CODE_EFFORT_LEVEL="high")
            cmd = [sys.executable, "-c", FAKE, before, after, "--model", "sample"]
            if agent == "opencode":
                cmd.extend(
                    ["--format", "json", "--session", "old", "--variant", "high"]
                )
            else:
                cmd.extend(["--output-format", "json", "--resume", "old"])
                if agent == "claude":
                    cmd.extend(["-p", "--effort", "high"])
            pids, chunks = [], []
            live = asyncio.Event()

            def emit(part):
                chunks.append(part)
                live.set()

            run = asyncio.create_task(
                stream(
                    dict(agent=agent, cwd=temp),
                    cmd,
                    b"test input",
                    env,
                    emit,
                    pids.append,
                    None,
                    None,
                )
            )
            try:
                await asyncio.wait_for(live.wait(), 5)
                self.assertEqual("".join(chunks), "你好")
                self.assertFalse(run.done())
                if cancel:
                    run.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await asyncio.wait_for(run, 6)
                else:
                    (Path(temp) / "release").touch()
                    self.assertEqual(
                        await asyncio.wait_for(run, 5), (answer, "session")
                    )
                    self.assertEqual("".join(chunks), expected)
                self.assertEqual(len(pids), 1)
                with self.assertRaises(ProcessLookupError):
                    os.kill(pids[0], 0)
            finally:
                if not run.done():
                    run.cancel()
                await asyncio.gather(run, return_exceptions=True)

    async def test_claude(self):
        await self.run_cli(
            "claude",
            lines(
                dict(type="system", session_id="session"),
                delta("thinking_delta", "private"),
                delta("input_json_delta", "private"),
                dict(delta("text_delta", "private"), parent_tool_use_id="child"),
                delta("text_delta", "你好"),
            ),
            lines(
                delta("text_delta", "！"),
                dict(
                    type="assistant",
                    message={"content": [{"type": "text", "text": "你好！"}]},
                ),
                dict(type="result", subtype="success", result="你好！", is_error=False),
            ),
            "你好！",
            "你好！",
        )

    async def test_gemini(self):
        await self.run_cli(
            "gemini",
            lines(
                dict(type="init", session_id="session"),
                dict(type="message", role="user", content="private"),
                dict(type="tool_use", content="private"),
                dict(type="message", role="assistant", delta=True, content="你好"),
            ),
            lines(
                dict(type="message", role="assistant", delta=True, content="！"),
                dict(type="result", status="success"),
            ),
            "你好！",
            "你好！",
        )

    async def test_opencode(self):
        await self.run_cli(
            "opencode",
            lines(
                dict(type="reasoning", part={"text": "private"}),
                dict(type="tool_use", part={"text": "private"}),
                dict(
                    type="text",
                    sessionID="session",
                    part={"type": "text", "text": "你好"},
                ),
            ),
            lines(
                dict(
                    type="text",
                    sessionID="session",
                    part={"type": "text", "text": "结束"},
                )
            ),
            "你好\n结束",
            "你好\n结束",
        )

    async def test_cancel(self):
        await self.run_cli(
            "claude", lines(delta("text_delta", "你好")), "", "", "", cancel=True
        )

    async def test_truncated(self):
        with tempfile.TemporaryDirectory() as temp:
            (Path(temp) / "release").touch()
            cmd = [
                sys.executable,
                "-c",
                FAKE,
                lines(delta("text_delta", "你好")),
                "",
                "--model",
                "sample",
                "--output-format",
                "json",
                "--resume",
                "old",
            ]
            with self.assertRaisesRegex(ValueError, "before its final event"):
                await stream(
                    dict(agent="claude", cwd=temp),
                    cmd,
                    b"test input",
                    None,
                    lambda part: None,
                    lambda pid: None,
                    None,
                    None,
                )

    async def test_ollama(self):
        release = asyncio.Event()
        received = []

        async def serve(req):
            received.append(await req.json())
            response = web.StreamResponse()
            await response.prepare(req)
            msg = '{"message":{"role":"assistant","thinking":"private","content":"你好"},"done":false}\n'.encode()
            cut = msg.index("你".encode()) + 1
            await response.write(msg[:cut])
            await response.write(msg[cut:])
            await asyncio.wait_for(release.wait(), 5)
            await response.write(b'{"message":{"content":"!"},"done":true}\n')
            await response.write_eof()
            return response

        app = web.Application()
        app.router.add_post("/api/chat", serve)
        payload = {
            "model": "sample",
            "messages": [{"role": "user", "content": "test", "images": ["aW1n"]}],
            "think": False,
            "stream": False,
        }
        async with TestServer(app) as server:
            chunks = []

            def emit(text):
                chunks.append(text)
                release.set()

            result = await asyncio.wait_for(
                stream(
                    {"agent": "ollama"},
                    None,
                    None,
                    None,
                    emit,
                    self.fail,
                    str(server.make_url("")).rstrip("/"),
                    payload,
                ),
                7,
            )
            self.assertEqual(result, ("你好!", None))
            self.assertEqual(chunks, ["你好", "!"])
            self.assertEqual(received, [dict(payload, stream=True)])
            self.assertIs(payload["stream"], False)


if __name__ == "__main__":
    unittest.main()
