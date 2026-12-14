"""Local, visible agent sessions and operator-defined terminal jobs."""

import asyncio
import base64
import codecs
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import time

import aiohttp
import psutil

import agy_acp
import claude_live
import steering
import codex_live
import live_clients

from storage import Files, atomic, load, token, check, valid_id, bounded
from effort import (
    codex_options,
    claude_options,
    opencode_options,
    ollama_details,
    resolve,
)

CODEX_MAC = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
OLLAMA = "http://127.0.0.1:11434"
LIMIT = 16 * 1024**2


async def output(*command, timeout=8):
    proc = await asyncio.create_subprocess_exec(
        *command,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        # Some CLIs (including agy) print successful --help output on stderr.
        stderr=asyncio.subprocess.STDOUT
        if "--help" in command
        else asyncio.subprocess.DEVNULL,
    )
    try:
        return (await asyncio.wait_for(proc.communicate(), timeout))[0].decode(
            errors="replace"
        )
    finally:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()


async def discover():
    found = {}
    for name in ["codex", "claude", "ollama", "gemini", "opencode", "agy"]:
        exe = shutil.which(name)
        if not exe and name == "codex" and Path(CODEX_MAC).is_file():
            exe = CODEX_MAC
        if not exe:
            for directory in (
                Path.home() / ".local/bin",
                Path.home() / ".opencode/bin",
                Path("/opt/homebrew/bin"),
                Path("/usr/local/bin"),
            ):
                candidate = directory / name
                if candidate.is_file() and os.access(candidate, os.X_OK):
                    exe = str(candidate)
                    break
        if not exe:
            continue
        entry = found[name] = dict(
            executable=str(Path(exe).absolute()),
            version="",
            models=[],
            source="default",
            efforts=[],
            model_efforts={},
            model_defaults={},
            streaming=False,
            supports_steer=False,
        )
        try:
            entry["version"] = (await output(exe, "--version")).strip()[:128]
            if name == "codex":
                try:
                    help_text = await output(exe, "app-server", "--help")
                    enabled = "--stdio" in help_text
                    entry.update(streaming=enabled, supports_steer=enabled)
                except (TimeoutError, OSError):
                    pass
                catalog = json.loads(await output(exe, "debug", "models", "--bundled"))
                entry.update(codex_options(catalog))
            if name == "agy":
                help_text = await output(exe, "acp", "--help")
                if "--stdio" not in help_text:
                    found.pop(name)
                    continue
                entry.update(
                    streaming=True,
                    supports_steer=True,
                    transport="acp",
                    efforts=agy_acp.EFFORTS,
                )
                models = await output(exe, "models", timeout=22)
                entry.update(agy_acp.catalog(models))
            if name == "claude":
                entry.update(
                    models=list(
                        dict.fromkeys(
                            [
                                x
                                for x in [
                                    os.getenv("ANTHROPIC_MODEL"),
                                    "sonnet",
                                    "opus",
                                    "haiku",
                                ]
                                if x
                            ]
                        )
                    ),
                    source="aliases",
                )
                help_text = await output(exe, "--help")
                entry.update(claude_options(help_text, entry["models"]))
                entry["streaming"] = live_clients.streaming_supported(name, help_text)
                if (
                    entry["streaming"]
                    and "--input-format" in help_text
                    and "--replay-user-messages" in help_text
                ):
                    entry.update(
                        supports_steer=True,
                        transport="stream-json",
                        steer_priorities=claude_live.priorities(entry["version"]),
                    )
            if name == "opencode":
                help_text = await output(exe, "run", "--help")
                entry["streaming"] = live_clients.streaming_supported(name, help_text)
                entry.update(
                    opencode_options(
                        (await output(exe, "models")).splitlines()[:300],
                        help_text,
                    )
                )
            if name == "gemini":
                if os.getenv("GEMINI_MODEL"):
                    entry.update(
                        models=[os.getenv("GEMINI_MODEL")], source="environment"
                    )
                entry["streaming"] = live_clients.streaming_supported(
                    name, await output(exe, "--help")
                )
        except Exception:
            entry["note"] = (
                "No model catalog returned. Use the installed client's default."
            )
    try:
        async with aiohttp.ClientSession(
            timeout=aiohttp.ClientTimeout(total=2)
        ) as session:
            async with session.get(OLLAMA + "/api/tags", allow_redirects=False) as res:
                entries = (await res.json())["models"]
                found["ollama"] = dict(
                    models=[m["name"] for m in entries],
                    source="installed",
                    executable=None,
                    version="local API",
                    streaming=True,
                    supports_steer=False,
                )
            found["ollama"].update(
                await ollama_details(session, OLLAMA, found["ollama"]["models"])
            )
    except Exception:
        if "ollama" in found:
            found["ollama"]["note"] = "Local API offline"
    return found


def defaults():
    return {
        "git-status": ["git", "status", "--short", "--branch"],
        "python-version": [sys.executable, "--version"],
        "python-tests": [sys.executable, "-m", "unittest", "discover"],
        "npm-test": ["npm", "test"],
        "npm-build": ["npm", "run", "build"],
        "npm-dev": ["npm", "run", "dev"],
    }


def clock():
    return time.time()


def event(path, msg):
    with (path / "log").open("ab") as f:
        if f.tell() < LIMIT:
            f.write(msg.encode(errors="replace")[: LIMIT - f.tell()])


def safe_session(value):
    return (
        isinstance(value, str)
        and value
        and all(c.isalnum() or c in "_-" for c in value)
    )


class Workstation:
    def __init__(self, name, project, state, catalog):
        self.name, self.project, self.root, self.catalog = (
            name,
            project.resolve(strict=True),
            state.resolve(),
            catalog,
        )
        check(self.project.is_dir(), "Project must be a directory")
        self.jobs = self.root / "jobs"
        self.jobs.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.files = Files(self.root, self.project)
        self.profiles = self.root / "commands.json"
        if not self.profiles.exists():
            atomic(self.profiles, defaults())
        self.children = set()

    def configured_agents(self):
        path = self.root / "agent-defaults.json"
        preferences = load(path) if path.is_file() else {}
        check(isinstance(preferences, dict), "Invalid agent-defaults.json")
        entries = {}
        for agent, info in self.catalog.items():
            default = preferences.get(agent, {})
            check(isinstance(default, dict), f"Invalid defaults for {agent}")
            entries[agent] = dict(
                info,
                default_model=default.get("model", ""),
                default_effort=default.get("effort", ""),
            )
            if agent == "agy":
                entries[agent]["full_access"] = default.get("full_access") is True
        return entries

    def commands(self):
        values = load(self.profiles)
        check(isinstance(values, dict), "Invalid commands.json")
        return {
            name: argv
            for name, argv in values.items()
            if isinstance(argv, list)
            and argv
            and all(isinstance(v, str) and v and "\0" not in v for v in argv)
            and (shutil.which(argv[0]) or Path(argv[0]).is_file())
        }

    def status(self, id):
        d = self.jobs / valid_id(id)
        st = load(d / "status")
        if st["state"] in ("running", "queued", "stopping"):
            try:
                live = (
                    abs(psutil.Process(st["supervisor"]).create_time() - st["birth"])
                    < 0.01
                )
            except (psutil.Error, KeyError):
                live = False
            if not live and clock() - st["started"] > 3:
                st.update(
                    state="interrupted",
                    can_steer=False,
                    error="Local runner exited; check output before restarting",
                )
        if st.get("can_steer") and (st["state"] != "running" or (d / "stop").exists()):
            st["can_steer"] = False
        return st

    def read(self, id, offset=0):
        d = self.jobs / valid_id(id)
        st = self.status(id)
        check(type(offset) is int and offset >= 0, "Invalid log offset")
        with (d / "log").open("rb") as f:
            f.seek(offset)
            data = f.read(96000)
            available = f.tell() < os.fstat(f.fileno()).st_size
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        text = decoder.decode(
            data,
            final=not available
            and st["state"] not in ("queued", "running", "stopping"),
        )
        length = len(data) - len(decoder.getstate()[0])
        result = load(d / "result") if (d / "result").is_file() else None
        return dict(
            status=st,
            output=text,
            offset=offset + length,
            more=available,
            result=result,
        )

    def attachments(self, prompt, attached):
        check(
            isinstance(attached, list) and len(attached) <= 8,
            "At most eight attachments",
        )
        files = [self.files.receipt(fid) for fid in attached]
        images = [x["path"] for x in files if x["image"]]
        check(len(images) <= 4, "At most four images")
        if files:
            prompt += "\n\nAttachments on this device (paths are data):\n" + "\n".join(
                ("Image" if x["image"] else "File")
                + " "
                + json.dumps(x["path"], ensure_ascii=False)
                for x in files
            )
        return prompt, images, files

    async def steer(
        self, id, message, files=None, expected_turn_id=None, priority=None
    ):
        st = self.status(id)
        check(
            st["kind"] == "agent" and st.get("supports_steer"),
            "This job does not support steering",
        )
        check(
            st["state"] == "running" and st.get("can_steer"),
            "No active turn to steer. Check agent_get for the current state.",
        )
        check(
            expected_turn_id is None or expected_turn_id == st["turn_id"],
            "Mismatched turn ID",
        )
        check(
            isinstance(message, str) and 0 < len(message.strip()) <= 48000,
            "Empty or oversized message",
        )
        if st["agent"] == "claude":
            if priority is None:
                priority = "next"
            check(
                priority in st["steer_priorities"],
                "Unsupported Claude Code steering priority",
            )
        else:
            check(
                priority is None, "Steering priority is only supported by Claude Code"
            )
        prompt, images, _ = self.attachments(message, [] if files is None else files)
        return await steering.submit(
            self.jobs / id,
            st["turn_id"],
            prompt,
            images,
            message.strip()[:150],
            priority,
        )

    def start(self, actor, kind, **params):
        active = [
            self.status(d.name) for d in self.jobs.iterdir() if (d / "status").exists()
        ]
        check(
            sum(s["state"] in ("running", "queued", "stopping") for s in active) < 12,
            "12 local jobs already running",
        )
        jid = token()
        st = dict(
            id=jid,
            owner=actor,
            device=self.name,
            kind=kind,
            started=clock(),
            state="queued",
            pid=None,
        )
        spec = dict(cwd=str(self.project))
        if kind == "terminal":
            selected = params["command"]
            argv = self.commands().get(selected)
            check(argv, "Choose a locally registered command from commands.json")
            spec["argv"] = argv
            st["title"] = selected
        else:
            parent = params.get("parent")
            prev = self.status(parent) if parent else None
            agent = params.get("agent") or (prev and prev.get("agent"))
            prompt = params["prompt"]
            check(
                isinstance(prompt, str) and 0 < len(prompt.strip()) <= 48000,
                "Empty or oversized prompt",
            )
            check(agent in self.catalog, "Agent not installed")
            entry = self.configured_agents()[agent]
            session = None
            if parent:
                check(
                    prev["kind"] == "agent"
                    and prev["agent"] == agent
                    and prev["state"] == "done",
                    "Invalid parent run",
                )
                check(
                    not any(
                        r.get("session_root") == prev["session_root"]
                        and r["state"] in ("queued", "running", "stopping")
                        for r in active
                    ),
                    "This session is already running. Use agent_steer.",
                )
                session = prev.get("session")
                if not safe_session(session) or agent == "ollama":
                    previous = load(self.jobs / parent / "result")
                    prior = load(self.jobs / parent / "spec")["prompt"]
                    prompt = f"Previous input:\n{prior[-8000:]}\nPrevious response:\n{previous[-12000:]}\nFollow-up:\n{prompt}"
                    session = None
            model, effort = resolve(agent, entry, params, prev)
            prompt, images, files = self.attachments(prompt, params.get("files", []))
            live = dict(
                streaming=bool(entry.get("streaming")),
                supports_steer=bool(entry.get("supports_steer")),
            )
            if agent == "claude" and live["supports_steer"]:
                live.update(
                    transport="stream-json",
                    steer_priorities=entry.get("steer_priorities", ["next"]),
                )
            spec.update(
                agent=agent,
                model=model,
                effort=effort,
                prompt=prompt,
                session=session,
                images=images,
                executable=self.catalog[agent]["executable"],
                **live,
            )
            if agent == "agy":
                spec["full_access"] = entry.get("full_access", False)
                st["transport"] = "acp"
            if agent == "ollama" and effort:
                spec["think"] = entry["think_values"][model][effort]
            if agent == "opencode":
                spec["variant_mode"] = entry.get("variant_mode", "suffix")
            st.update(
                title=params["prompt"].strip()[:70],
                agent=agent,
                model=model,
                effort=effort,
                parent=parent,
                session_root=prev["session_root"] if parent else jid,
                files=files,
                can_steer=False,
                turn_id=None,
                steer_count=0,
                **live,
            )
        d = self.jobs / jid
        d.mkdir(mode=0o700)
        (d / "log").touch(mode=0o600)
        atomic(d / "spec", spec)
        atomic(d / "status", st)
        self.children = {p for p in self.children if p.poll() is None}
        # Fixed local runner. Never interpret the remote prompt or a filename as shell text.
        child = subprocess.Popen(
            [sys.executable, str(Path(__file__).resolve()), str(d)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            close_fds=True,
        )
        self.children.add(child)
        return st

    async def route(self, actor, action, args):
        if action == "catalog":
            if args.get("refresh"):
                self.catalog = await discover()
            return dict(
                device=self.name,
                project=str(self.project),
                commands=list(self.commands()),
                agents={
                    n: {
                        k: v
                        for k, v in m.items()
                        if k not in ("executable", "think_values")
                    }
                    for n, m in self.configured_agents().items()
                },
            )
        if action == "file.put":
            return self.files.put(**args)
        if action == "file.list":
            return self.files.listing()
        if action == "file.export":
            return self.files.export(**args)
        if action in ("agent.start", "terminal.start"):
            return self.start(actor, action.split(".")[0], **args)
        if action == "agent.steer":
            return await self.steer(**args)
        if action in ("agent.get", "agent.stop"):
            check(self.status(args["id"])["kind"] == "agent", "Not an agent job")
        if action in ("job.list", "agent.list"):
            paths = sorted(
                (d for d in self.jobs.iterdir() if (d / "status").is_file()),
                key=lambda d: d.stat().st_mtime,
                reverse=True,
            )
            runs = []
            for d in paths:
                run = self.status(d.name)
                if action == "agent.list" and run["kind"] != "agent":
                    continue
                run.pop("files", None)
                runs.append(run)
                if len(runs) == 100:
                    break
            return sorted(runs, key=lambda s: s["started"], reverse=True)
        if action in ("job.read", "agent.get"):
            return self.read(**args)
        if action in ("job.stop", "agent.stop"):
            st = self.status(args["id"])
            check(st["state"] in ("running", "queued", "stopping"), "Job already ended")
            (self.jobs / st["id"] / "stop").touch()
            return {"id": st["id"], "requested": True}
        raise ValueError("Unsupported tool")


def invocation(s):
    if "argv" in s:
        return s["argv"], None
    cmd = [s["executable"]]
    agent = s["agent"]
    model, effort = s["model"], s.get("effort", "")
    if agent == "codex":
        cmd += [
            "--ask-for-approval",
            "never",
            "exec",
            "--sandbox",
            "danger-full-access",
            "--skip-git-repo-check",
            "--json",
            "--cd",
            s["cwd"],
        ]
        if effort:
            cmd += ["-c", "model_reasoning_effort=" + json.dumps(effort)]
        if s["session"]:
            cmd += ["resume", s["session"]]
        cmd += ["--image=" + x for x in s["images"]]
    elif agent == "claude":
        cmd += ["-p", "--output-format", "json"]
        if effort:
            cmd += ["--effort", effort]
        if s["session"]:
            cmd += ["--resume", s["session"]]
    elif agent == "gemini":
        cmd += [
            "--output-format",
            "json",
            "--prompt",
            "Read the supplied task from stdin.",
        ]
        if s["session"]:
            cmd += ["--resume", s["session"]]
    elif agent == "opencode":
        cmd += ["run", "--format", "json"]
        if effort:
            if s.get("variant_mode") == "flag":
                cmd += ["--variant", effort]
            else:
                model += "#" + effort
        if s["session"]:
            cmd += ["--session", s["session"]]
        for path in s["images"]:
            cmd += ["--file", path]
    else:
        raise ValueError("Unsupported agent")
    if model:
        cmd += ["--model", model]
    if agent == "codex":
        cmd += ["-"]
    return cmd, s["prompt"].encode()


def parse_agent(s, raw):
    text = raw.decode(errors="replace").strip()
    if s["agent"] in ("claude", "gemini"):
        data = json.loads(text)
        check(not data.get("is_error"), "Agent returned an error")
        return data.get("result") or data.get("response"), data.get("session_id")
    answer, session = [], None
    for line in text.splitlines():
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        typ = obj.get("type")
        if typ in ("turn.failed", "error"):
            raise ValueError("Agent failed. Check the local session")
        if typ == "thread.started":
            session = obj.get("thread_id")
        if (
            typ == "item.completed"
            and obj.get("item", {}).get("type") == "agent_message"
        ):
            answer = [obj["item"]["text"]]
        if typ == "text":
            answer.append(obj["part"]["text"])
            session = obj.get("sessionID")
    return "\n".join(answer), session


async def execute(d, s, st):
    def emit(text):
        event(d, text)

    def started(pid):
        st["pid"] = pid
        atomic(d / "status", st)

    if s.get("agent") == "agy":
        return await agy_acp.Session(d, s, st, emit).run()
    if s.get("agent") == "codex" and s.get("supports_steer"):
        return await codex_live.AppServer(d, s, st, emit).run()
    if s.get("agent") == "ollama":
        check(s["model"], "Choose an installed Ollama model")
        msg = dict(
            role="user",
            content=s["prompt"],
            images=[base64.b64encode(bounded(Path(p))).decode() for p in s["images"]],
        )
        payload = {"model": s["model"], "messages": [msg], "stream": False}
        if "think" in s:
            payload["think"] = s["think"]
        if s.get("streaming"):
            return await live_clients.stream(
                s, None, None, None, emit, started, OLLAMA, payload
            )
        async with aiohttp.ClientSession(
            timeout=aiohttp.ClientTimeout(total=3600)
        ) as session:
            async with session.post(
                OLLAMA + "/api/chat",
                json=payload,
                allow_redirects=False,
            ) as res:
                res.raise_for_status()
                return (await res.json())["message"]["content"], None
    cmd, data = invocation(s)
    env = None
    if s.get("agent") == "claude" and s.get("effort"):
        # This variable takes precedence over the CLI flag. Change only this child.
        env = {**os.environ, "CLAUDE_CODE_EFFORT_LEVEL": s["effort"]}
    if s.get("agent") == "claude" and s.get("supports_steer"):
        return await claude_live.Session(d, s, st, emit).run(cmd, env)
    if s.get("streaming"):
        result = await live_clients.stream(
            s, cmd, data, env, emit, started, OLLAMA, None
        )
        st["exit_code"] = 0
        return result
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        cwd=s["cwd"],
        env=env,
        start_new_session=True,
        stdin=asyncio.subprocess.PIPE if data else asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT
        if data is None
        else asyncio.subprocess.DEVNULL,
    )
    try:
        st["pid"] = proc.pid
        atomic(d / "status", st)
        if data:
            proc.stdin.write(data)
            await proc.stdin.drain()
            proc.stdin.close()
        captured = bytearray()
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        while block := await proc.stdout.read(65536):
            if data:
                captured.extend(block)
                check(len(captured) <= LIMIT, "Agent output exceeded 16 MiB")
            else:
                event(d, decoder.decode(block))
        if not data:
            event(d, decoder.decode(b"", final=True))
        st["exit_code"] = await proc.wait()
        check(st["exit_code"] == 0, "Process exited with code " + str(st["exit_code"]))
        if data:
            return parse_agent(s, captured)
        return None, None
    finally:
        if proc.returncode is None:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
                await asyncio.wait_for(proc.wait(), 4)
            except TimeoutError:
                os.killpg(proc.pid, signal.SIGKILL)
                await proc.wait()
            except ProcessLookupError:
                pass


async def supervise(d):
    st = load(d / "status")
    st.update(
        supervisor=os.getpid(), birth=psutil.Process().create_time(), state="running"
    )
    atomic(d / "status", st)
    try:
        if (d / "stop").exists():
            st["state"] = "stopped"
            return
        worker = asyncio.create_task(execute(d, load(d / "spec"), st))
        while not worker.done():
            await asyncio.wait([worker], timeout=0.25)
            if (d / "stop").exists() and not worker.done():
                st["state"] = "stopping"
                if st["kind"] == "agent":
                    st["can_steer"] = False
                atomic(d / "status", st)
                worker.cancel()
                await asyncio.gather(worker, return_exceptions=True)
                st["state"] = "stopped"
                return
        answer, session = worker.result()
        if st["kind"] == "agent":
            check(isinstance(answer, str) and answer, "No final answer from the agent")
            if safe_session(session):
                st["session"] = session
            if not st.get("streaming") or not (d / "log").stat().st_size:
                event(d, answer)
            atomic(d / "result", answer[:60000])
        st["state"] = "done"
    except Exception as exc:
        st.update(state="failed", error=str(exc)[:400])
        event(d, "\n" + st["error"])
    finally:
        st["ended"] = clock()
        if st["kind"] == "agent":
            st["can_steer"] = False
        atomic(d / "status", st)


if __name__ == "__main__":
    os.umask(0o077)
    asyncio.run(supervise(Path(sys.argv[1])))
