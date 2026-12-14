"""Antigravity CLI (agy) over ACP v1 stdio. One process per Hub task."""

import asyncio
import json
from pathlib import Path
import re
import time

from image_io import Picture
from live_clients import _terminate
from storage import atomic, b64, bounded, check, load, token

EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"]
LIMIT = 16 * 1024**2


def catalog(text):
    """agy models prints model-variant<TAB>label. ACP exposes two selectors."""
    names = {}
    for line in text.splitlines():
        name, sep, label = line.partition("\t")
        if (
            not sep
            or not label
            or not re.fullmatch(r"[A-Za-z0-9][\w./:@-]{0,159}", name)
        ):
            continue
        base, _, level = name.rpartition("-")
        if base and level in EFFORTS:
            names.setdefault(base, set()).add(level)
        else:
            names.setdefault(name, set())
    return dict(
        models=list(names),
        source="acp",
        model_efforts={
            name: [v for v in EFFORTS if v in levels] for name, levels in names.items()
        },
    )


def selector(options, category):
    return next(
        (o for o in options if o.get("category", o.get("id")) == category), None
    )


def choices(option):
    for item in option.get("options", []):
        if "options" in item:
            yield from choices(item)
        elif "value" in item:
            yield item["value"]


class Session:
    def __init__(self, directory, spec, status, emit):
        self.d, self.spec, self.status, self.emit = directory, spec, status, emit
        self.sid = None
        self.seq = 0
        self.parts = []
        self.size = 0
        self.active = {}
        self.image = False

    def publish(self, **fields):
        self.status.update(fields)
        atomic(self.d / "status", self.status)

    async def send(self, **message):
        packet = json.dumps(dict(jsonrpc="2.0", **message), ensure_ascii=False)
        self.proc.stdin.write(packet.encode() + b"\n")
        await self.proc.stdin.drain()

    async def request(self, method, **params):
        self.seq += 1
        await self.send(method=method, id=self.seq, params=params)
        return self.seq

    async def receive(self):
        data = await self.proc.stdout.readline()
        check(data, "agy ACP disconnected before completion")
        obj = json.loads(data)
        method = obj.get("method")
        if not method:
            return obj
        params = obj.get("params", {})
        if "id" in obj:
            if method == "session/request_permission":
                await self.send(
                    id=obj["id"], result={"outcome": {"outcome": "cancelled"}}
                )
                self.publish(permission_denied=True)
                self.emit("\n[agy 需要本机授权，已取消此次工具请求]\n")
            else:
                await self.send(
                    id=obj["id"],
                    error=dict(code=-32601, message="Unsupported ACP client request"),
                )
        elif (
            method == "session/update"
            and self.active
            and params.get("sessionId") == self.sid
        ):
            # Loading an existing conversation may replay the entire transcript.
            update = params.get("update", {})
            content = update.get("content", {})
            if (
                update.get("sessionUpdate") == "agent_message_chunk"
                and content.get("type") == "text"
            ):
                text = content["text"]
                self.size += len(text.encode())
                check(self.size <= LIMIT, "Agent output exceeded 16 MiB")
                self.parts.append(text)
                self.emit(text)
        return None

    @staticmethod
    def result(obj, method):
        if error := obj.get("error"):
            if error.get("code") == -32000:
                raise ValueError("Sign in locally with agy before starting an ACP task")
            raise ValueError(
                f"agy {method}: {str(error.get('message', 'request failed'))[:250]}"
            )
        check(isinstance(obj.get("result"), dict), "Invalid ACP response")
        return obj["result"]

    async def call(self, method, **params):
        async with asyncio.timeout(45):
            key = await self.request(method, **params)
            while True:
                obj = await self.receive()
                if obj and obj.get("id") == key:
                    return self.result(obj, method)

    async def configure(self):
        init = await self.call(
            "initialize",
            protocolVersion=1,
            clientCapabilities={},
            clientInfo=dict(name="agent-hub", version="1.0"),
        )
        check(init.get("protocolVersion") == 1, "Unsupported ACP protocol")
        caps = init.get("agentCapabilities", {})
        self.image = bool(caps.get("promptCapabilities", {}).get("image"))
        base = dict(cwd=self.spec["cwd"], mcpServers=[])
        prior = self.spec["session"]
        if prior:
            resume = "resume" in (caps.get("sessionCapabilities") or {})
            check(
                resume or caps.get("loadSession"),
                "agy does not support session recovery",
            )
            session = await self.call(
                "session/resume" if resume else "session/load", sessionId=prior, **base
            )
        else:
            session = await self.call("session/new", **base)
        self.sid = session.get("sessionId", prior)
        check(
            isinstance(self.sid, str) and self.sid and (not prior or prior == self.sid),
            "Unexpected agy session",
        )
        options = session.get("configOptions", [])
        # Changing model replaces the available thought levels.
        for category, value in (
            ("model", self.spec["model"]),
            ("thought_level", self.spec["effort"]),
        ):
            if not value:
                continue
            option = selector(options, category)
            check(
                option and value in choices(option),
                f"agy does not offer {category}={value}",
            )
            if option.get("currentValue") != value:
                updated = await self.call(
                    "session/set_config_option",
                    sessionId=self.sid,
                    configId=option["id"],
                    value=value,
                )
                options = updated["configOptions"]
                chosen = selector(options, category)
                check(
                    chosen and chosen.get("currentValue") == value,
                    f"agy rejected {category}={value}",
                )
        self.publish(
            session=self.sid,
            turn_id=token(),
            active_model=(selector(options, "model") or {}).get("currentValue"),
            active_effort=(selector(options, "thought_level") or {}).get(
                "currentValue"
            ),
        )

    async def prompt(self, text, paths, pending=None):
        blocks = [dict(type="text", text=text)]
        if self.image:
            for path in paths:
                data = bounded(Path(path))
                fmt = Picture.inspect(data).format
                blocks.append(
                    dict(type="image", mimeType="image/" + fmt, data=b64(data))
                )
        rid = await self.request("session/prompt", sessionId=self.sid, prompt=blocks)
        self.active[rid] = pending

    def receipt(self, pending, delivery, error=None):
        key = pending["key"]
        if pending.get("sent"):
            if self.status.get("last_steer_id") == key:
                self.publish(last_steer_delivery=delivery)
            if error:
                self.emit("\n[agy 未接受追加指令] " + str(error) + "\n")
            return
        if error:
            result = dict(error=str(error))
        else:
            result = dict(
                id=self.d.name,
                turn_id=self.status["turn_id"],
                steer_id=key,
                accepted=True,
                delivery=delivery,
            )
            self.publish(
                steer_count=self.status["steer_count"] + 1,
                last_steer=pending["summary"],
                last_steer_id=key,
                last_steer_delivery=delivery,
            )
        atomic(self.d / ("reply-" + key), result)
        (self.d / ("pending-" + key)).unlink(missing_ok=True)
        pending["sent"] = True

    async def check_mail(self):
        now = time.monotonic()
        # Concurrent prompts can resolve in either order or only at turn end.
        # Report delivery to the local process separately from its later response.
        queued = set()
        for pending in self.active.values():
            if pending:
                queued.add(pending["key"])
                if not pending.get("sent") and now >= pending["notify_at"]:
                    self.receipt(pending, "sent")
        for path in sorted(self.d.glob("pending-*")):
            key = path.name.removeprefix("pending-")
            if key in queued:
                continue
            try:
                data = load(path)
            except FileNotFoundError:
                continue
            pending = dict(key=key, summary=data["summary"], notify_at=now + 0.3)
            try:
                check(
                    self.status.get("supports_steer")
                    and self.status.get("can_steer")
                    and self.status["turn_id"] == data["turn"]
                    and not (self.d / "stop").exists(),
                    "No matching active agy turn",
                )
                check(now < data["deadline"], "Steer expired before delivery")
                check(len(self.active) < 16, "Too many outstanding agy prompts")
                await self.prompt(data["prompt"], data["images"], pending)
            except ValueError as exc:
                self.receipt(pending, "rejected", exc)

    def finish_prompt(self, obj):
        rid = obj.get("id")
        if rid not in self.active:
            return
        pending = self.active.pop(rid)
        try:
            response = self.result(obj, "session/prompt")
            reason = response.get("stopReason")
            check(reason == "end_turn", f"agy ended with {reason}")
        except ValueError as exc:
            if not pending:
                raise
            self.receipt(pending, "rejected", exc)
            return
        if pending:
            self.receipt(pending, "confirmed")

    async def run(self):
        cmd = [self.spec["executable"], "acp", "--stdio"]
        if self.spec.get("full_access"):
            cmd.append("--dangerously-skip-permissions")
        self.proc = await asyncio.create_subprocess_exec(
            *cmd,
            cwd=self.spec["cwd"],
            start_new_session=True,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            limit=LIMIT,
        )
        try:
            self.publish(pid=self.proc.pid)
            await self.configure()
            await self.prompt(self.spec["prompt"], self.spec["images"])
            self.publish(can_steer=self.status.get("supports_steer", False))
            next_check = 0
            while self.active:
                if time.monotonic() >= next_check:
                    await self.check_mail()
                    next_check = time.monotonic() + 0.1
                try:
                    async with asyncio.timeout(0.1):
                        obj = await self.receive()
                except TimeoutError:
                    continue
                if obj:
                    self.finish_prompt(obj)
            self.publish(can_steer=False)
            return "".join(self.parts), self.sid
        except asyncio.CancelledError:
            if self.sid and self.active:
                try:
                    async with asyncio.timeout(2):
                        await self.send(
                            method="session/cancel", params=dict(sessionId=self.sid)
                        )
                        while self.active:
                            obj = await self.receive()
                            if obj:
                                self.active.pop(obj.get("id"), None)
                except (TimeoutError, ConnectionError, ValueError):
                    pass
            raise
        except TimeoutError as exc:
            raise ValueError("agy ACP setup timed out") from exc
        finally:
            self.proc.stdin.close()
            try:
                await asyncio.wait_for(self.proc.wait(), 1)
            except TimeoutError:
                await _terminate(self.proc)
