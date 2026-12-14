# /// script
# requires-python = ">=3.12"
# dependencies = ["aiohttp==3.14.5","cryptography==51.0.1","mcp==1.30.0","pillow==13.0.0","psutil==7.2.2"]
# ///
"""Agent Hub · paired terminals, files and subagents."""

import argparse
import asyncio
import json
import os
from pathlib import Path
import sys
import time

import aiohttp
from aiohttp import web

from jobs import Workstation, discover, defaults
from storage import load, check, valid_id, atomic
from tls_config import server_tls
from wire import (
    API,
    application,
    initialize,
    connect,
    unpack,
    pack,
    validate_url,
    Remote,
)


async def respond(ws, config, machine, msg):
    rid = valid_id(msg["id"])
    sender = msg["sender"]
    key = config["peers"][sender]
    label = f"{API}|{sender}|{config['name']}|{rid}"
    try:
        req = unpack(key, label, msg["data"])
        check(abs(time.time() - req["time"]) < 120, "Check both system clocks")
        seen = machine.root / "received"
        seen.mkdir(exist_ok=True)
        # One-shot request IDs, still enforced after the laptop reconnects.
        if req["action"] in (
            "agent.start",
            "agent.steer",
            "agent.stop",
            "terminal.start",
            "job.stop",
        ):
            try:
                (seen / rid).touch(exist_ok=False)
            except FileExistsError:
                raise ValueError("Duplicate request") from None
        if req["action"] not in (
            "agent.get",
            "agent.list",
            "job.read",
            "job.list",
            "file.put",
            "file.export",
        ):
            print(sender, req["action"], flush=True)
        data = await machine.route(sender, req["action"], req["args"])
        answer = {"value": data}
    except Exception as exc:
        answer = {"error": str(exc)[:400] or "Invalid authenticated message"}
    encoded = pack(key, label + "|reply", answer)
    if len(encoded) > 1000000:
        encoded = pack(
            key, label + "|reply", {"error": "Response too large. Narrow the query"}
        )
    try:
        await ws.send_json(dict(op="reply", id=rid, data=encoded))
    except (ConnectionError, aiohttp.ClientError):
        # The runner still owns the job. Never resend a side effect on reconnect.
        return


async def work(config, project, state):
    check(config["kind"] == "computer", "A remote profile cannot host jobs")
    machine = Workstation(config["name"], project, state, await discover())
    print(
        "Project",
        machine.project,
        " | Agents",
        list(machine.catalog),
        " | Codex Full Access",
        flush=True,
    )
    print("Registered commands", machine.profiles, flush=True)
    while True:
        try:
            async with aiohttp.ClientSession() as session:
                ws = await connect(session, config, True)
                print(config["name"], "online", flush=True)
                # A slow steer acknowledgement must not block reads or cancellation.
                pending = set()

                def finished(task):
                    pending.discard(task)
                    if not task.cancelled() and task.exception():
                        print(
                            "Client request failed",
                            type(task.exception()).__name__,
                            file=sys.stderr,
                        )

                try:
                    async for msg in ws:
                        if msg.type != aiohttp.WSMsgType.TEXT:
                            break
                        obj = msg.json()
                        if obj.get("op") == "call":
                            if len(pending) >= 32:
                                await asyncio.wait(
                                    pending, return_when=asyncio.FIRST_COMPLETED
                                )
                            task = asyncio.create_task(
                                respond(ws, config, machine, obj)
                            )
                            pending.add(task)
                            task.add_done_callback(finished)
                finally:
                    if pending:
                        await asyncio.gather(*pending, return_exceptions=True)
        except PermissionError:
            raise
        except (
            aiohttp.ClientError,
            OSError,
            TimeoutError,
            ValueError,
            KeyError,
        ) as exc:
            print(type(exc).__name__, file=sys.stderr)
        print("Disconnected. Retrying in 4 seconds. Ctrl+C to quit.", flush=True)
        await asyncio.sleep(4)


async def query(config, args):
    async with Remote(config) as conn:
        if args.op == "devices":
            return await conn.request("devices")
        return await conn.peer(args.device, args.op, **json.loads(args.params))


def main():
    os.umask(0o077)
    p = argparse.ArgumentParser(description=__doc__)
    commands = p.add_subparsers(dest="command", required=True)
    s = commands.add_parser("init")
    s.add_argument("url")
    s.add_argument("--out", type=Path, default=Path("vault"))
    s.add_argument("--computers", nargs="+", default=["tz", "mac-a", "mac-b"])
    s.add_argument("--remotes", nargs="+", default=["phone", "web"])
    s.add_argument("--self-signed", action="store_true")
    commands.add_parser("probe")
    register = commands.add_parser(
        "register", help="Locally register a named terminal command"
    )
    register.add_argument("--state", type=Path)
    register.add_argument("profile", type=Path)
    register.add_argument("alias")
    register.add_argument("argv", nargs=argparse.REMAINDER)
    for name in ("server", "client", "mcp", "query"):
        s = commands.add_parser(name)
        s.add_argument("profile", type=Path)
        if name == "server":
            s.add_argument("--bind", default="127.0.0.1")
            s.add_argument("--port", type=int)
            s.add_argument("--library", type=Path, default=Path("library"))
        elif name == "client":
            s.add_argument("project", type=Path)
            s.add_argument("--state", type=Path)
        elif name == "query":
            s.add_argument("op", nargs="?", default="devices")
            s.add_argument("device", nargs="?")
            s.add_argument("params", nargs="?", default="{}")
    a = p.parse_args()
    if a.command == "init":
        initialize(a.out, a.url, a.computers, a.remotes, a.self_signed)
        print("Created one private profile per device in", a.out)
        return
    if a.command == "probe":
        print(json.dumps(asyncio.run(discover()), indent=2, ensure_ascii=False))
        return
    config = load(a.profile)
    if a.command == "register":
        check(config["kind"] == "computer", "Choose the local computer profile")
        check(
            a.alias
            and len(a.alias) <= 64
            and all(c.isalnum() or c in "_-." for c in a.alias),
            "Invalid command name",
        )
        argv = a.argv[1:] if a.argv[:1] == ["--"] else a.argv
        check(argv and all(argv), "Specify the local executable and arguments after --")
        state = a.state or Path.home() / ".agent-hub" / "state" / config["name"]
        state.mkdir(parents=True, exist_ok=True, mode=0o700)
        path = state / "commands.json"
        entries = load(path) if path.exists() else defaults()
        entries[a.alias] = argv
        atomic(path, entries)
        print("Registered", a.alias, "in", path)
    elif a.command == "server":
        tls = server_tls(config)
        check(
            tls or a.bind in ("127.0.0.1", "::1"), "Use TLS for a non-loopback listener"
        )
        u = validate_url(config["url"])
        port = a.port or (
            (u.port or 443)
            if tls
            else (u.port if u.scheme == "ws" and u.port else 8765)
        )
        web.run_app(
            application(config, a.library),
            host=a.bind,
            port=port,
            ssl_context=tls,
            access_log=None,
        )
    elif a.command == "client":
        asyncio.run(
            work(
                config,
                a.project,
                a.state or Path.home() / ".agent-hub" / "state" / config["name"],
            )
        )
    elif a.command == "mcp":
        from mcp_api import start

        start(config)
    else:
        print(json.dumps(asyncio.run(query(config, a)), indent=2, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
