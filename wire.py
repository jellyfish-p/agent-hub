"""Human-paired clients. The relay only routes authenticated endpoint or library frames."""

import asyncio
import hashlib
import json
from pathlib import Path
import re
import secrets
import ssl
import time
from urllib.parse import urlsplit

import aiohttp
from aiohttp import web
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from storage import CHUNK, Library, atomic, b64, check, decode, info, token, valid_id

WIRE = 1024 * 1024
API = "a1"


def seal(key, label, raw):
    nonce = secrets.token_bytes(12)
    return b64(nonce + AESGCM(decode(key)).encrypt(nonce, raw, label.encode()))


def unseal(key, label, raw):
    data = decode(raw)
    return AESGCM(decode(key)).decrypt(data[:12], data[12:], label.encode())


def pack(key, label, obj):
    return seal(key, label, json.dumps(obj, ensure_ascii=False).encode())


def unpack(key, label, data):
    return json.loads(unseal(key, label, data))


def validate_url(url):
    u = urlsplit(url)
    check(
        u.hostname
        and u.path == "/ws"
        and not (u.username or u.password or u.query or u.fragment)
        and (
            u.scheme == "wss"
            or (u.scheme == "ws" and u.hostname in ("127.0.0.1", "localhost", "::1"))
        ),
        "Use wss://your-host/ws (ws:// is for loopback tests only)",
    )
    return u


def initialize(folder, url, computers, remotes, self_signed=False):
    from tls_config import make_tls

    parsed = validate_url(url)
    ids = computers + remotes
    check(
        len(ids) == len(set(ids))
        and all(re.fullmatch("[a-z][a-z0-9-]{0,30}", x) for x in ids),
        "Choose unique lowercase device IDs",
    )
    check(
        not set(ids) & {"server", "constructor", "prototype", "toString"},
        "Reserved name",
    )
    check(not self_signed or parsed.scheme == "wss", "TLS requires wss://")
    tls = make_tls(url) if self_signed else None
    folder.mkdir(mode=0o700, parents=True, exist_ok=False)

    def secret():
        return b64(secrets.token_bytes(32))

    group = secret()
    server = dict(tls=tls, url=url, devices={})
    pairs = {}
    for name in ids:
        password = secret()
        peers = {}
        for target in ids:
            if name in computers or target in computers:
                peers[target] = pairs.setdefault(
                    tuple(sorted((name, target))), secret()
                )
        kind = "computer" if name in computers else "remote"
        server["devices"][name] = dict(
            kind=kind, digest=hashlib.sha256(password.encode()).hexdigest()
        )
        atomic(
            folder / (name + ".secret.json"),
            dict(
                v=API,
                name=name,
                kind=kind,
                url=url,
                password=password,
                peers=peers,
                library=group,
                cert=tls["cert"] if tls else None,
            ),
        )
    atomic(folder / "server.secret.json", server)


class Exchange:
    def __init__(self, config, library):
        self.devices = config["devices"]
        self.hosts = {}
        self.waiting = {}
        self.library = Library(library)

    async def socket(self, request):
        origin = request.headers.get("Origin")
        if origin and urlsplit(origin).netloc != request.host:
            raise web.HTTPForbidden()
        ws = web.WebSocketResponse(max_msg_size=WIRE, heartbeat=25, compress=False)
        await ws.prepare(request)
        host = None
        try:
            hello = await asyncio.wait_for(ws.receive_json(), 8)
            name = hello["name"]
            entry = self.devices.get(name)
            digest = hashlib.sha256(hello["password"].encode()).hexdigest()
            if not entry or not secrets.compare_digest(digest, entry["digest"]):
                await ws.close(code=4003, message=b"Pairing failed")
                return ws
            if hello.get("serve"):
                if entry["kind"] != "computer" or name in self.hosts:
                    await ws.close(
                        code=4009, message=b"Duplicate or unauthorized device"
                    )
                    return ws
                self.hosts[name] = ws
                host = name
            await ws.send_json({"ready": name})
            async for msg in ws:
                if msg.type != aiohttp.WSMsgType.TEXT:
                    break
                item = msg.json()
                op, rid = item["op"], valid_id(item["id"])
                try:
                    if op == "reply":
                        pending = self.waiting.get(rid)
                        if pending and pending[1] is ws:
                            self.waiting.pop(rid)
                            if not pending[0].closed:
                                await pending[0].send_json(
                                    dict(id=rid, data=item["data"])
                                )
                        continue
                    if op == "devices":
                        out = [
                            dict(name=n, online=n in self.hosts)
                            for n, v in self.devices.items()
                            if v["kind"] == "computer"
                        ]
                    elif op == "peer":
                        target = self.hosts.get(item.get("to"))
                        check(
                            target is not None and not target.closed, "Device offline"
                        )
                        check(
                            rid not in self.waiting and len(self.waiting) < 1024, "Busy"
                        )
                        self.waiting[rid] = (ws, target, time.monotonic())
                        await target.send_json(
                            dict(op="call", id=rid, sender=name, data=item["data"])
                        )
                        continue
                    elif op.startswith("library."):
                        out = self.library.request(name, op, **item["args"])
                    else:
                        raise ValueError("Unknown operation")
                    await ws.send_json(dict(id=rid, data=out))
                except Exception as exc:
                    if self.waiting.get(rid, (None,))[0] is ws:
                        self.waiting.pop(rid)
                    reason = (
                        str(exc)
                        if isinstance(exc, ValueError)
                        else "Operation unavailable"
                    )
                    await ws.send_json(dict(id=rid, error=reason))
        except (KeyError, ValueError, TypeError, TimeoutError, ConnectionError):
            await ws.close(code=4000, message=b"Invalid session")
        finally:
            if host and self.hosts.get(host) is ws:
                del self.hosts[host]
            for rid, (src, dst, when) in list(self.waiting.items()):
                if ws is src or ws is dst or time.monotonic() - when > 90:
                    self.waiting.pop(rid, None)
                    if src is not ws and not src.closed:
                        try:
                            await src.send_json(
                                dict(
                                    id=rid,
                                    error="Device disconnected. Check the job list before retrying",
                                )
                            )
                        except ConnectionError:
                            pass
        return ws


def application(config, root):
    app = web.Application()
    exchange = Exchange(config, root)
    app.router.add_get("/ws", exchange.socket)

    async def assets(request):
        name = request.match_info.get("asset", "index.html")
        if name not in {"index.html", "style.css", "ui.js", "wire.js", "icon.svg"}:
            raise web.HTTPNotFound()
        return web.FileResponse(
            Path(__file__).parent / "web" / name,
            headers={
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
                "Content-Security-Policy": "default-src 'self'; connect-src 'self' ws://127.0.0.1:* ws://localhost:* wss:; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
            },
        )

    app.router.add_get("/", assets)
    app.router.add_get("/{asset}", assets)
    return app


async def connect(session, cfg, serve=False):
    validate_url(cfg["url"])
    opts = {}
    if cfg.get("cert"):
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        ctx.load_verify_locations(cadata=cfg["cert"])
        opts["ssl"] = ctx
    ws = await session.ws_connect(cfg["url"], heartbeat=20, max_msg_size=WIRE, **opts)
    await ws.send_json(dict(name=cfg["name"], password=cfg["password"], serve=serve))
    try:
        ready = await asyncio.wait_for(ws.receive_json(), 10)
        check(ready.get("ready") == cfg["name"], "Pairing refused")
    except Exception:
        await ws.close()
        raise PermissionError("Pairing refused or duplicate client") from None
    return ws


class Remote:
    """One controller session per MCP tool invocation, reusing the socket for its file chunks."""

    def __init__(self, cfg):
        self.cfg = cfg

    async def __aenter__(self):
        self.session = aiohttp.ClientSession()
        try:
            self.ws = await connect(self.session, self.cfg)
        except BaseException:
            await self.session.close()
            raise
        return self

    async def __aexit__(self, *args):
        await self.session.close()

    async def request(self, op, rid=None, **args):
        rid = rid or token()
        await self.ws.send_json(dict(op=op, id=rid, **args))
        obj = await asyncio.wait_for(self.ws.receive_json(), 45)
        check(obj["id"] == rid, "Mismatched reply")
        check("error" not in obj, obj.get("error"))
        return obj["data"]

    async def peer(self, to, action, **args):
        rid = token()
        key = self.cfg["peers"][to]
        label = f"{API}|{self.cfg['name']}|{to}|{rid}"
        data = pack(key, label, dict(action=action, args=args, time=int(time.time())))
        reply = unpack(
            key, label + "|reply", await self.request("peer", rid, to=to, data=data)
        )
        check("error" not in reply, reply.get("error"))
        return reply["value"]

    async def send(self, target, name, data):
        meta = info(name, data)
        r = await self.peer(target, "file.put", **meta)
        while r["offset"] < len(data):
            n = r["offset"]
            r = await self.peer(
                target, "file.put", **meta, offset=n, data=b64(data[n : n + CHUNK])
            )
            check(
                r["offset"] == min(n + CHUNK, len(data)), "Missing chunk acknowledgment"
            )
        check(r["receipt"]["sha256"] == meta["sha256"], "Wrong file receipt")
        return r["receipt"]

    async def fetch(self, target, name):
        meta = await self.peer(target, "file.export", name=name)
        data = bytearray()
        for offset in range(0, meta["size"], CHUNK):
            data.extend(
                decode(
                    (await self.peer(target, "file.export", name=name, offset=offset))[
                        "data"
                    ]
                )
            )
        check(info(name, data) == meta, "Output changed during transfer")
        return bytes(data)

    async def lib(self, action, **args):
        return await self.request("library." + action, args=args)

    async def publish(self, name, data):
        fid, key = token(), self.cfg["library"]
        meta = info(name, data)
        await self.lib(
            "begin",
            id=fid,
            count=(len(data) + CHUNK - 1) // CHUNK,
            data=pack(key, fid, meta),
        )
        try:
            for i, n in enumerate(range(0, len(data), CHUNK)):
                await self.lib(
                    "put",
                    id=fid,
                    index=i,
                    data=seal(key, f"{fid}:{i}", data[n : n + CHUNK]),
                )
            await self.lib("finish", id=fid)
        except Exception:
            try:
                await self.lib("delete", id=fid)
            except Exception:
                pass
            raise
        return dict(id=fid, **meta)

    async def shared(self):
        return [
            dict(
                id=x["id"],
                owner=x["owner"],
                **unpack(self.cfg["library"], x["id"], x["data"]),
            )
            for x in await self.lib("list")
        ]

    async def read_shared(self, fid):
        entry = next((x for x in await self.shared() if x["id"] == fid), None)
        check(entry, "Shared file not found")
        data = bytearray()
        for i in range((entry["size"] + CHUNK - 1) // CHUNK):
            block = await self.lib("get", id=fid, index=i)
            data.extend(unseal(self.cfg["library"], f"{fid}:{i}", block["data"]))
        check(
            hashlib.sha256(data).hexdigest() == entry["sha256"]
            and len(data) == entry["size"],
            "Damaged shared file",
        )
        return entry["name"], bytes(data)
