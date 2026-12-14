# /// script
# requires-python = ">=3.12"
# dependencies = ["aiohttp==3.14.5","psutil==7.2.2","pillow==13.0.0"]
# ///
"""Optional macOS integration test. Real Codex with a private local Responses fixture."""

import asyncio
import base64
import json
import os
from pathlib import Path
import shutil
import tempfile
from unittest.mock import patch

from aiohttp import web
from aiohttp.test_utils import TestServer

from jobs import CODEX_MAC, Workstation
from storage import b64, info


async def main():
    binary = shutil.which("codex") or CODEX_MAC
    if not Path(binary).is_file() or not shutil.which("sandbox-exec"):
        raise SystemExit(
            "This optional check requires Codex CLI and macOS sandbox-exec."
        )
    first, release = asyncio.Event(), asyncio.Event()
    requests = []
    marker = "followup-83a"

    async def respond(req):
        body = await req.json()
        users = [obj for obj in body["input"] if obj.get("role") == "user"]
        steered = marker in str(users)
        has_image = "input_image" in str(users)
        requests.append(
            (body["model"], body["reasoning"]["effort"], steered, has_image)
        )
        n = len(requests)
        res = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
        await res.prepare(req)

        async def send(name, **values):
            payload = json.dumps(dict(type=name, **values))
            await res.write(f"event: {name}\ndata: {payload}\n\n".encode())

        response = dict(
            id=f"resp_{n}",
            object="response",
            created_at=1770000000,
            model=body["model"],
        )
        message = dict(
            type="message",
            id=f"msg_{n}",
            role="assistant",
            phase="commentary" if n == 1 else "final_answer",
        )
        text = {1: "正在检查。", 2: "已处理补充要求。", 3: "续聊成功。"}[n]
        try:
            await send(
                "response.created",
                response=dict(response, status="in_progress", output=[]),
            )
            await send(
                "response.output_item.added",
                output_index=0,
                item=dict(message, status="in_progress", content=[]),
            )
            await send(
                "response.output_text.delta",
                item_id=message["id"],
                output_index=0,
                content_index=0,
                delta=text,
            )
            if n == 1:
                first.set()
                await asyncio.wait_for(release.wait(), 20)
            item = dict(
                message,
                status="completed",
                content=[dict(type="output_text", text=text, annotations=[])],
            )
            await send("response.output_item.done", output_index=0, item=item)
            await send(
                "response.completed",
                response=dict(
                    response,
                    status="completed",
                    output=[item],
                    usage=dict(input_tokens=7, output_tokens=4, total_tokens=11),
                ),
            )
        except ConnectionResetError:
            pass  # The CLI can cancel the first HTTP stream on a steer.
        return res

    app = web.Application()
    app.router.add_post("/v1/responses", respond)
    with tempfile.TemporaryDirectory() as scratch:
        root = Path(scratch).resolve()
        project = root / "project"
        home = root / "codex"
        project.mkdir()
        home.mkdir()
        async with TestServer(app) as server:
            (home / "config.toml").write_text(f'''model_provider="fixture"
[model_providers.fixture]
name="Loopback"
base_url="{server.make_url("/v1")}"
wire_api="responses"
request_max_retries=0
stream_max_retries=0
''')
            wrapper = root / "codex-local"
            wrapper.write_text("""#!/bin/sh
exec /usr/bin/sandbox-exec -p '(version 1) (allow default) (deny network*) (allow network-outbound (remote ip "localhost:*")) (allow network* (local unix-socket) (remote unix-socket))' "$LOCAL_CODEX" "$@"
""")
            wrapper.chmod(0o700)
            machine = Workstation(
                "demo",
                project,
                root / "state",
                {
                    "codex": dict(
                        streaming=True,
                        supports_steer=True,
                        executable=str(wrapper),
                        models=["gpt-5.5"],
                        efforts=["medium", "high"],
                    )
                },
            )

            async def rpc(action, **params):
                return await machine.route("test", action, params)

            async def wait(id, condition):
                async with asyncio.timeout(15):
                    while True:
                        r = await rpc("agent.get", id=id)
                        if condition(r):
                            return r
                        if r["status"]["state"] in ("failed", "done", "stopped"):
                            raise AssertionError(r)
                        await asyncio.sleep(0.06)

            env = dict(
                HOME=str(root),
                CODEX_HOME=str(home),
                LOCAL_CODEX=binary,
                PATH="/usr/bin:/bin:/usr/sbin:/sbin",
                TMPDIR=str(root),
                LANG="en_US.UTF-8",
            )
            with patch.dict(os.environ, env, clear=True):
                try:
                    job = await rpc(
                        "agent.start",
                        agent="codex",
                        prompt="Output a status update.",
                        model="gpt-5.5",
                        effort="high",
                    )
                    jid = job["id"]
                    live = await wait(
                        jid,
                        lambda r: (
                            r["status"]["can_steer"] and "正在检查。" in r["output"]
                        ),
                    )
                    assert (
                        first.is_set()
                        and not release.is_set()
                        and live["result"] is None
                    )
                    print(
                        "PASS real Codex delta appeared before mock HTTP response finished"
                    )
                    image = base64.b64decode(
                        "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA"
                    )
                    meta = info("followup.webp", image)
                    rec = await rpc("file.put", **meta, offset=0, data=b64(image))
                    ack = await rpc(
                        "agent.steer",
                        id=jid,
                        message=marker,
                        files=[rec["receipt"]["id"]],
                        expected_turn_id=live["status"]["turn_id"],
                    )
                    assert (
                        ack["accepted"] and ack["turn_id"] == live["status"]["turn_id"]
                    )
                    release.set()
                    done = await wait(jid, lambda r: r["status"]["state"] == "done")
                    assert (
                        done["result"] == "已处理补充要求。"
                        and done["output"].count(done["result"]) == 1
                    ), done
                    assert requests[:2] == [
                        ("gpt-5.5", "high", False, False),
                        ("gpt-5.5", "high", True, True),
                    ], requests
                    print(
                        "PASS same Codex turn received an image and text, final answer present once"
                    )
                    nxt = await rpc(
                        "agent.start", parent=jid, prompt="Confirm.", effort="medium"
                    )
                    finished = await wait(
                        nxt["id"], lambda r: r["status"]["state"] == "done"
                    )
                    assert finished["status"]["session"] == done["status"]["session"]
                    assert (
                        finished["status"]["turn_id"] != ack["turn_id"]
                        and requests[-1][1] == "medium"
                    )
                    assert finished["result"] == "续聊成功。", finished
                    print(
                        "PASS same Codex thread resumed with a new turn and changed effort"
                    )
                finally:
                    release.set()
                    for job in await rpc("agent.list"):
                        if job["state"] in ("running", "queued"):
                            await rpc("agent.stop", id=job["id"])
                    for proc in machine.children:
                        await asyncio.to_thread(proc.wait, 10)


if __name__ == "__main__":
    asyncio.run(main())
