"""Claude Code bidirectional stream-json for a single persistent Hub job."""

import asyncio
import io
import json
from pathlib import Path
import re
import time
import uuid

from image_io import Picture
from live_clients import LIMIT, _command, _terminate
from storage import atomic, b64, bounded, check, load, token


def priorities(version):
    # A conservative Hub compatibility baseline, not a claimed upstream minimum.
    match = re.search(r"\b(\d+)\.(\d+)\.(\d+)", version)
    if match and tuple(map(int, match.groups())) >= (2, 1, 286):
        return ["next", "now", "later"]
    return ["next"]


def message(text, paths, session, priority=None):
    blocks = [dict(type="text", text=text)]
    for path in paths:
        raw = bounded(Path(path))
        mime = "image/" + Picture.inspect(raw).format
        blocks.append(
            dict(
                type="image", source=dict(type="base64", media_type=mime, data=b64(raw))
            )
        )
    obj = dict(
        type="user",
        uuid=str(uuid.uuid4()),
        session_id=session or "",
        parent_tool_use_id=None,
        message=dict(role="user", content=blocks),
    )
    if priority:
        obj["priority"] = priority
    return obj


class Session:
    def __init__(self, directory, spec, status, emit):
        self.d, self.s, self.st, self.emit = directory, spec, status, emit
        self.sid = spec["session"]
        self.turn = token()
        self.outstanding = {}
        self.final = None
        self.partial = io.StringIO()
        self.separate = False
        self.size = 0
        self.idle_deadline = None

    def publish(self, **fields):
        self.st.update(fields)
        atomic(self.d / "status", self.st)

    async def send(self, text, images, pending=None):
        obj = message(text, images, self.sid, pending["priority"] if pending else None)
        self.proc.stdin.write(json.dumps(obj, ensure_ascii=False).encode() + b"\n")
        await self.proc.stdin.drain()
        self.outstanding[obj["uuid"]] = pending

    def receipt(self, pending, delivery):
        key = pending["key"]
        if pending.get("delivery"):
            if pending["delivery"] != delivery:
                pending["delivery"] = delivery
                if self.st.get("last_steer_id") == key:
                    self.publish(last_steer_delivery=delivery)
            return
        pending["delivery"] = delivery
        self.publish(
            steer_count=self.st["steer_count"] + 1,
            last_steer=pending["summary"],
            last_steer_id=key,
            last_steer_priority=pending["priority"],
            last_steer_delivery=delivery,
        )
        atomic(
            self.d / ("reply-" + key),
            dict(
                id=self.d.name,
                turn_id=self.turn,
                steer_id=key,
                accepted=True,
                priority=pending["priority"],
                delivery=delivery,
            ),
        )
        (self.d / ("pending-" + key)).unlink(missing_ok=True)

    async def mail(self):
        now = time.monotonic()
        queued = set()
        for pending in self.outstanding.values():
            if pending:
                queued.add(pending["key"])
                if not pending.get("delivery") and now >= pending["notify"]:
                    self.receipt(pending, "sent")
        mailbox = []
        for path in self.d.glob("pending-*"):
            key = path.name.removeprefix("pending-")
            if key in queued:
                continue
            try:
                data = load(path)
            except FileNotFoundError:
                continue
            mailbox.append((data["deadline"], key, path, data))
        # Deadlines are based on the same monotonic clock and preserve arrival
        # order when several devices send during one poll interval.
        for _, key, path, data in sorted(mailbox):
            try:
                check(
                    self.st["can_steer"]
                    and data["turn"] == self.turn
                    and not (self.d / "stop").exists(),
                    "No matching active Claude job",
                )
                check(
                    time.monotonic() < data["deadline"], "Steer expired before delivery"
                )
                check(len(self.outstanding) < 32, "Too many pending Claude messages")
                priority = data["priority"]
                check(
                    priority in self.st["steer_priorities"],
                    "Unsupported Claude priority",
                )
                pending = dict(
                    key=key,
                    summary=data["summary"],
                    priority=priority,
                    submitted_at_result=self.st.get("claude_results", 0),
                    notify=now + 0.3,
                )
                await self.send(data["prompt"], data["images"], pending)
            except ValueError as exc:
                atomic(self.d / ("reply-" + key), dict(error=str(exc)))
                path.unlink(missing_ok=True)

    def append(self, text):
        if not text:
            return
        if self.separate and self.size:
            text = "\n\n" + text
        self.separate = False
        self.size += len(text.encode())
        check(self.size <= LIMIT, "Agent output exceeded 16 MiB")
        self.partial.write(text)
        self.emit(text)

    def finish(self, record):
        # Modern CLIs identify all user messages covered by a result, including
        # batched instructions. Older versions only echo input on consumption.
        ids = record.get("user_message_uuids")
        if not isinstance(ids, list) or not ids:
            # A replay can precede the previous turn's result. A queued 'later'
            # message cannot be completed by that first result.
            completed = self.st.get("claude_results", 0)
            ids = [
                key
                for key, p in self.outstanding.items()
                if not p
                or (
                    p.get("started")
                    and (
                        p["priority"] != "later" or completed > p["submitted_at_result"]
                    )
                )
            ]
        for key in ids:
            pending = self.outstanding.pop(key, None)
            if pending:
                self.receipt(pending, "confirmed")
        interrupted = any(
            p and p["priority"] == "now" for p in self.outstanding.values()
        )
        failed = record.get("is_error") or record.get("subtype", "success") != "success"
        if failed and not (
            interrupted and record.get("subtype") == "error_during_execution"
        ):
            raise ValueError(
                "Claude Code returned an error: "
                + str(record.get("subtype", "unknown"))
            )
        text = self.partial.getvalue()
        answer = record.get("result")
        if isinstance(answer, str) and answer and not failed:
            if not text.endswith(answer):
                if answer.startswith(text):
                    self.separate = False
                    self.append(answer[len(text) :])
                else:
                    self.separate = True
                    self.append(answer)
        else:
            answer = text.strip()
        self.final = answer
        self.partial = io.StringIO()
        self.separate = True
        self.publish(
            can_steer=bool(self.outstanding),
            claude_results=self.st.get("claude_results", 0) + 1,
        )
        # A dropped/rejected queued prompt must not leave an idle CLI open forever.
        self.idle_deadline = time.monotonic() + 45

    def receive(self, record):
        if record.get("parent_tool_use_id"):
            return
        sid = record.get("session_id")
        if sid and not self.sid:
            self.sid = sid
            self.publish(session=sid)
        if sid and self.sid != sid:
            return
        kind = record.get("type")
        if kind == "command_lifecycle" or (kind == "user" and record.get("isReplay")):
            key = (
                record.get("command_uuid")
                if kind == "command_lifecycle"
                else record.get("uuid")
            )
            state = record.get("state") if kind == "command_lifecycle" else "started"
            pending = self.outstanding.get(key)
            if pending and state in ("queued", "started", "completed"):
                self.receipt(pending, "confirmed")
                if state != "queued":
                    pending["started"] = True
                    self.idle_deadline = None
        elif kind == "stream_event":
            self.idle_deadline = None
            event = record.get("event", {})
            delta = event.get("delta", {})
            if event.get("type") == "content_block_start":
                self.separate = True
            elif (
                event.get("type") == "content_block_delta"
                and delta.get("type") == "text_delta"
            ):
                self.append(delta.get("text"))
        elif kind == "result":
            self.finish(record)

    async def run(self, cmd, env):
        args = _command("claude", cmd) + [
            "--input-format",
            "stream-json",
            "--replay-user-messages",
        ]
        # A replay can include the four original base64-encoded images.
        self.proc = await asyncio.create_subprocess_exec(
            *args,
            cwd=self.s["cwd"],
            env=env,
            start_new_session=True,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            limit=128 * 1024**2,
        )
        try:
            self.publish(pid=self.proc.pid)
            await self.send(self.s["prompt"], self.s["images"])
            self.publish(turn_id=self.turn, can_steer=True)
            next_scan = 0
            while self.outstanding:
                if time.monotonic() >= next_scan:
                    await self.mail()
                    next_scan = time.monotonic() + 0.1
                check(
                    self.idle_deadline is None or time.monotonic() < self.idle_deadline,
                    "Claude did not start a queued instruction. Check the session before retrying.",
                )
                try:
                    async with asyncio.timeout(0.1):
                        raw = await self.proc.stdout.readline()
                except TimeoutError:
                    continue
                check(raw, "Claude Code closed before completing all messages")
                self.receive(json.loads(raw))
            self.proc.stdin.close()
            # Drain lifecycle notifications after the last result before reaping.
            try:
                async with asyncio.timeout(10):
                    while await self.proc.stdout.read(65536):
                        pass
                    code = await self.proc.wait()
            except TimeoutError as exc:
                raise ValueError(
                    "Claude Code did not exit after its final result"
                ) from exc
            self.st["exit_code"] = code
            check(code == 0, f"Claude Code exited with code {code}")
            return self.final, self.sid
        finally:
            self.proc.stdin.close()
            await _terminate(self.proc)
