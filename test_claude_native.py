# /// script
# requires-python = ">=3.12"
# dependencies = ["aiohttp==3.14.5","psutil==7.2.2","pillow==13.0.0"]
# ///
"""Optional macOS check with the official CLI and an isolated loopback Messages API."""

import asyncio
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
from unittest.mock import patch

from aiohttp import web
from aiohttp.test_utils import TestServer

from jobs import Workstation


async def check_priority(exe, priority):
    release = asyncio.Event()
    redirected = asyncio.Event()
    calls = []

    async def response(request):
        if request.path != "/v1/messages":
            return web.json_response({"input_tokens": 10})
        obj = await request.json()
        changed = "FOLLOWUP-7C" in str(obj["messages"])
        if changed:
            redirected.set()
        calls.append(changed)
        res = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
        await res.prepare(request)

        async def send(name, **fields):
            payload = json.dumps(dict(type=name, **fields))
            await res.write(f"event: {name}\ndata: {payload}\n\n".encode())

        try:
            msg = dict(
                type="message",
                id=f"msg_test_{len(calls)}",
                model=obj["model"],
                role="assistant",
                content=[],
                stop_reason=None,
                stop_sequence=None,
                usage=dict(input_tokens=10, output_tokens=0),
            )
            await send("message_start", message=msg)
            await send(
                "content_block_start", index=0, content_block=dict(type="text", text="")
            )

            async def delta(text):
                await send(
                    "content_block_delta",
                    index=0,
                    delta=dict(type="text_delta", text=text),
                )

            await delta("second" if changed else "first")
            if not changed:
                await asyncio.wait_for(release.wait(), 20)
                await delta("-finished")
            await send("content_block_stop", index=0)
            await send(
                "message_delta",
                delta=dict(stop_reason="end_turn", stop_sequence=None),
                usage=dict(output_tokens=5),
            )
            await send("message_stop")
        except ConnectionError:
            # 'now' cancels the first HTTP response.
            pass
        return res

    app = web.Application()
    app.router.add_route("*", "/{tail:.*}", response)
    with tempfile.TemporaryDirectory() as home:
        root = Path(home).resolve()
        work = root / "project"
        work.mkdir()
        wrapper = root / "claude-fixture"
        wrapper.write_text("""#!/bin/sh
exec /usr/bin/sandbox-exec -p '(version 1) (allow default) (deny network*) (allow network-outbound (remote ip "localhost:*")) (allow network* (local unix-socket) (remote unix-socket))' "$FIXTURE_CLAUDE" "$@"
""")
        wrapper.chmod(0o700)
        async with TestServer(app) as srv:
            env = dict(
                HOME=str(root),
                PATH="/usr/bin:/bin:/usr/sbin:/sbin",
                LANG="en_US.UTF-8",
                TMPDIR=str(root),
                CLAUDE_CONFIG_DIR=str(root / ".claude"),
                FIXTURE_CLAUDE=exe,
                ANTHROPIC_API_KEY="local-fixture-only",
                ANTHROPIC_BASE_URL=str(srv.make_url("")).rstrip("/"),
                CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
                DISABLE_AUTOUPDATER="1",
            )
            caps = {
                "claude": dict(
                    executable=str(wrapper),
                    streaming=True,
                    supports_steer=True,
                    steer_priorities=["next", "now", "later"],
                    models=["sonnet"],
                    efforts=["high"],
                )
            }
            machine = Workstation("fixture", work, root / "state", caps)
            with patch.dict(os.environ, env, clear=True):
                job = machine.start(
                    "test",
                    "agent",
                    agent="claude",
                    prompt="Start.",
                    model="sonnet",
                    effort="high",
                )
                jid = job["id"]

                async def wait(condition):
                    async with asyncio.timeout(15):
                        while True:
                            page = machine.read(jid)
                            if condition(page):
                                return page
                            assert page["status"]["state"] in ("queued", "running"), (
                                page
                            )
                            await asyncio.sleep(0.04)

                try:
                    live = await wait(
                        lambda p: p["status"]["can_steer"] and p["output"] == "first"
                    )
                    ack = await machine.route(
                        "test",
                        "agent.steer",
                        dict(
                            id=jid,
                            message="FOLLOWUP-7C",
                            expected_turn_id=live["status"]["turn_id"],
                            priority=priority,
                        ),
                    )
                    assert ack["priority"] == priority and ack["accepted"]
                    if priority == "now":
                        await asyncio.wait_for(redirected.wait(), 6)
                    else:
                        await asyncio.sleep(0.15)
                        assert not redirected.is_set()
                    release.set()
                    result = await wait(lambda p: p["status"]["state"] == "done")
                    assert calls == [False, True] and result["result"] == "second", (
                        calls,
                        result,
                    )
                    assert (
                        result["output"].count("second") == 1
                        and result["output"].count("first") == 1
                    )
                    assert ("-finished" in result["output"]) == (priority != "now")
                    assert result["status"]["last_steer_delivery"] == "confirmed"
                    print(
                        f"PASS Claude {priority}: {result['output']!r}, final={result['result']!r}"
                    )
                finally:
                    release.set()
                    if machine.status(jid)["state"] in ("queued", "running"):
                        await machine.route("test", "agent.stop", dict(id=jid))
                    for proc in machine.children:
                        await asyncio.to_thread(proc.wait, 10)


async def main():
    exe = sys.argv[1] if len(sys.argv) > 1 else shutil.which("claude")
    if not exe or not shutil.which("sandbox-exec"):
        raise SystemExit(
            "This optional test requires macOS sandbox-exec and the Claude Code binary."
        )
    for priority in ("next", "now", "later"):
        await check_priority(str(Path(exe).resolve(strict=True)), priority)


if __name__ == "__main__":
    asyncio.run(main())
