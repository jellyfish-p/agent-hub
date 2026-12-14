"""One local Codex app-server per durable Hub job, speaking JSON-RPC on stdio."""

import asyncio
import json
import os
import signal
import time
from pathlib import Path

from storage import atomic, check, load
from steering import ACK_TIMEOUT

MAX_EVENT = 16 * 1024**2


def inputs(prompt, images):
    return [
        {"type": "text", "text": prompt},
        *({"type": "localImage", "path": path} for path in images),
    ]


class AppServer:
    """Only public agent messages enter the log. Never forward arbitrary RPC frames."""

    def __init__(self, directory, spec, status, emit):
        self.directory, self.spec, self.status = directory, spec, status
        self.emit = emit
        self.thread = self.turn = None
        self.seq = 0
        self.finished = None
        self.last_item = None
        self.parts = []
        self.answer = ""
        self.written = 0

    def publish(self, **fields):
        self.status.update(fields)
        atomic(self.directory / "status", self.status)

    async def send(self, obj):
        self.proc.stdin.write(json.dumps(obj, ensure_ascii=False).encode() + b"\n")
        await self.proc.stdin.drain()

    async def receive(self):
        line = await self.proc.stdout.readline()
        check(line, "Codex app-server disconnected before completion")
        obj = json.loads(line)
        if "method" not in obj:
            return obj
        if "id" in obj:
            # No arbitrary server-initiated client requests or automatic approvals.
            await self.send(
                dict(
                    id=obj["id"],
                    error=dict(code=-32601, message="Unsupported client request"),
                )
            )
        else:
            self.notification(obj["method"], obj.get("params") or {})

    async def rpc(self, method, params, timeout=60):
        self.seq += 1
        rid = self.seq
        async with asyncio.timeout(timeout):
            await self.send(dict(id=rid, method=method, params=params))
            while True:
                obj = await self.receive()
                if obj is not None and obj.get("id") == rid:
                    if obj.get("error"):
                        raise ValueError(
                            f"Codex {method}: {obj['error']['message'][:300]}"
                        )
                    return obj["result"]

    def text(self, key, piece, complete=False):
        if key != self.last_item:
            if self.last_item is not None:
                self.emit("\n\n")
            self.last_item, self.parts = key, []
        if complete:
            # Codex sends the whole message again after its individual deltas.
            prefix = "".join(self.parts)
            self.answer = piece or prefix
            piece = self.answer[len(prefix) :] if self.answer.startswith(prefix) else ""
        if piece:
            self.written += len(piece.encode())
            check(self.written <= MAX_EVENT, "Agent output exceeded 16 MiB")
            self.parts.append(piece)
            self.emit(piece)

    def notification(self, method, p):
        if not self.thread or p.get("threadId") != self.thread or self.finished:
            return
        turn = p.get("turn") or {}
        tid = p.get("turnId") or turn.get("id")
        if not tid or (self.turn and self.turn != tid):
            return
        if method == "turn/started":
            self.turn = tid
        elif method == "item/agentMessage/delta":
            self.text(p["itemId"], p["delta"])
        elif method == "item/completed":
            item = p["item"]
            if item.get("type") == "agentMessage":
                self.text(item["id"], item.get("text", ""), complete=True)
        elif method == "turn/completed":
            self.finished = turn
            self.publish(can_steer=False)

    async def steer(self, request: Path):
        key = request.name.removeprefix("pending-")
        try:
            data = load(request)
        except FileNotFoundError:
            return
        try:
            check(
                not self.finished
                and data["turn"] == self.turn
                and self.status["can_steer"]
                and not (self.directory / "stop").exists(),
                "No matching active Codex turn",
            )
            check(time.monotonic() < data["deadline"], "Steer expired before delivery")
            ack = await self.rpc(
                "turn/steer",
                dict(
                    threadId=self.thread,
                    expectedTurnId=self.turn,
                    input=inputs(data["prompt"], data["images"]),
                ),
                ACK_TIMEOUT,
            )
            check(ack["turnId"] == self.turn, "Unexpected turn acknowledgement")
            self.publish(
                steer_count=self.status["steer_count"] + 1,
                last_steer=data["summary"],
                last_steer_id=key,
            )
            result = dict(
                accepted=True, id=self.directory.name, turn_id=self.turn, steer_id=key
            )
        except TimeoutError:
            result = dict(
                error="Codex did not confirm delivery. Check agent_get before retrying."
            )
        except ValueError as exc:
            result = dict(error=str(exc))
        atomic(self.directory / ("reply-" + key), result)
        request.unlink(missing_ok=True)

    async def run_turn(self):
        await self.rpc(
            "initialize",
            dict(clientInfo=dict(name="agent_hub", title="Agent Hub", version="1.0")),
        )
        await self.send(dict(method="initialized", params={}))
        s = self.spec
        opts = dict(cwd=s["cwd"], approvalPolicy="never", sandbox="danger-full-access")
        if s["model"]:
            opts["model"] = s["model"]
        if s["session"]:
            opts["threadId"] = s["session"]
            opts["excludeTurns"] = True  # Avoid replaying the full thread on stdio.
        th = await self.rpc("thread/resume" if s["session"] else "thread/start", opts)
        self.thread = th["thread"]["id"]
        check(
            not s["session"] or self.thread == s["session"], "Unexpected Codex thread"
        )
        args = dict(threadId=self.thread, input=inputs(s["prompt"], s["images"]))
        if s["model"]:
            args["model"] = s["model"]
        if s["effort"]:
            args["effort"] = s["effort"]
        turn = (await self.rpc("turn/start", args))["turn"]
        check(not self.turn or self.turn == turn["id"], "Unexpected Codex turn")
        self.turn = turn["id"]
        self.publish(
            session=self.thread, turn_id=self.turn, can_steer=not self.finished
        )
        next_check = 0
        while not self.finished:
            # One reader serializes steering with notifications. Avoid scanning the
            # job directory on every token, even when stdout is continuously ready.
            if time.monotonic() >= next_check:
                for request in sorted(self.directory.glob("pending-*")):
                    await self.steer(request)
                next_check = time.monotonic() + 0.1
            if self.finished:
                break
            try:
                async with asyncio.timeout(0.1):
                    await self.receive()
            except TimeoutError:
                pass
        if self.finished["status"] != "completed":
            detail = self.finished.get("error") or {}
            raise ValueError(
                detail.get("message") or "Codex turn " + self.finished["status"]
            )
        return self.answer or "".join(self.parts), self.thread

    async def run(self):
        self.proc = await asyncio.create_subprocess_exec(
            self.spec["executable"],
            "app-server",
            "--stdio",
            cwd=self.spec["cwd"],
            start_new_session=True,
            limit=MAX_EVENT,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            self.publish(pid=self.proc.pid)
            return await self.run_turn()
        except asyncio.CancelledError:
            if self.turn and not self.finished:
                try:
                    await self.rpc(
                        "turn/interrupt",
                        dict(threadId=self.thread, turnId=self.turn),
                        2,
                    )
                except Exception:
                    pass
            raise
        except TimeoutError as exc:
            raise ValueError("Codex app-server did not respond in time") from exc
        finally:
            self.proc.stdin.close()
            try:
                await asyncio.wait_for(self.proc.wait(), 1.5)
            except TimeoutError:
                try:
                    os.killpg(self.proc.pid, signal.SIGTERM)
                    await asyncio.wait_for(self.proc.wait(), 2)
                except TimeoutError:
                    os.killpg(self.proc.pid, signal.SIGKILL)
                    await self.proc.wait()
                except ProcessLookupError:
                    pass
            self.status["exit_code"] = self.proc.returncode
