"""Stream only user-visible assistant text from local non-Codex clients."""

import asyncio
import io
import json
import os
import signal

import aiohttp

from storage import check

LIMIT = 16 * 1024**2


def streaming_supported(agent, help_text):
    """Only select command flags that the installed client advertises."""
    if agent == "ollama":
        return True
    if agent == "opencode":
        return "--format" in help_text and "json" in help_text
    if agent in ("claude", "gemini"):
        return (
            "--output-format" in help_text
            and "stream-json" in help_text
            and (agent != "claude" or "--include-partial-messages" in help_text)
        )
    return False


def _command(agent, cmd):
    result = list(cmd)
    if agent in ("claude", "gemini"):
        result[result.index("--output-format") + 1] = "stream-json"
    if agent == "claude":
        result.extend(["--verbose", "--include-partial-messages"])
    return result


async def _records(reader):
    """Split NDJSON across arbitrary transport chunks, even inside UTF-8."""
    pending = bytearray()
    while block := await reader.read(65536):
        lines = block.split(b"\n")
        for line in lines[:-1]:
            pending.extend(line)
            check(len(pending) <= LIMIT, "Agent event exceeded 16 MiB")
            if pending.strip():
                yield json.loads(pending)
            pending.clear()
        pending.extend(lines[-1])
        check(len(pending) <= LIMIT, "Agent event exceeded 16 MiB")
    if pending.strip():
        yield json.loads(pending)


async def _read(agent, reader, emit):
    # Only explicit text fields are public. Do not forward tool inputs, partial
    # JSON, reasoning, system events, stderr or nested subagent transcripts.
    text = io.StringIO()
    session = final = None
    size = 0
    done = False
    separate = False

    def append(chunk):
        nonlocal size, separate
        if not isinstance(chunk, str) or not chunk:
            return
        if separate and size:
            chunk = "\n" + chunk
        separate = False
        size += len(chunk.encode())
        check(size <= LIMIT, "Agent output exceeded 16 MiB")
        text.write(chunk)
        emit(chunk)

    async for record in _records(reader):
        check(isinstance(record, dict), "Invalid agent event")
        kind = record.get("type")
        if agent == "claude":
            if record.get("parent_tool_use_id"):
                continue
            session = record.get("session_id") or session
            if kind == "stream_event":
                event = record["event"]
                delta = event.get("delta", {})
                if event.get("type") == "content_block_start":
                    separate = True
                elif (
                    event.get("type") == "content_block_delta"
                    and delta.get("type") == "text_delta"
                ):
                    append(delta.get("text"))
            elif kind == "result":
                check(
                    not record.get("is_error")
                    and record.get("subtype", "success") == "success",
                    "Claude Code returned an error",
                )
                final = record.get("result")
                done = True
        elif agent == "gemini":
            if kind == "init":
                session = record.get("session_id")
            elif kind == "message" and record.get("role") == "assistant":
                append(record.get("content"))
            elif kind == "result":
                check(record.get("status") == "success", "Gemini returned an error")
                done = True
        elif agent == "opencode":
            # OpenCode's run --format json emits one event per completed
            # text part on some releases, rather than a delta per token.
            check(kind != "error", "OpenCode returned an error")
            if kind == "text":
                part = record.get("part", record)
                if part.get("type", "text") == "text" and not part.get("ignored"):
                    session = (
                        record.get("sessionID") or part.get("sessionID") or session
                    )
                    separate = True
                    append(part.get("text"))
        elif agent == "ollama":
            check(not record.get("error"), "Ollama returned an error")
            message = record.get("message", {})
            if message.get("role", "assistant") == "assistant":
                append(message.get("content"))
            if record.get("done") is True:
                done = True
                break

    check(done or agent == "opencode", f"{agent} stream ended before its final event")
    # Claude's result repeats the last assistant message. Preserve the exact
    # final answer separately while avoiding a second copy in the live log.
    content = text.getvalue()
    if isinstance(final, str) and final:
        if not content.endswith(final):
            if final.startswith(content):
                separate = False
                append(final[len(content) :])
            else:
                separate = True
                append(final)
        return final, session
    check(content, "No final answer from the agent")
    return content, session


async def _terminate(proc):
    """Reap the whole process group, including when an event parser fails."""

    async def drain():
        while await proc.stdout.read(65536):
            pass
        await proc.wait()

    if proc.returncode is None:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
            await asyncio.wait_for(drain(), 4)
        except TimeoutError:
            os.killpg(proc.pid, signal.SIGKILL)
            await drain()
        except ProcessLookupError:
            await proc.wait()


async def stream(s, cmd, data, env, emit, started, ollama_url, payload):
    """Send one prompt, publish text as it arrives, and return (answer, session)."""
    agent = s["agent"]
    if agent == "ollama":
        async with aiohttp.ClientSession(
            timeout=aiohttp.ClientTimeout(total=3600)
        ) as session:
            async with session.post(
                ollama_url + "/api/chat",
                json={**payload, "stream": True},
                allow_redirects=False,
            ) as res:
                check(res.status == 200, f"Ollama returned HTTP {res.status}")
                return await _read(agent, res.content, emit)

    check(agent in ("claude", "gemini", "opencode"), "Unknown streaming agent")
    proc = await asyncio.create_subprocess_exec(
        *_command(agent, cmd),
        cwd=s["cwd"],
        env=env,
        start_new_session=True,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        started(proc.pid)
        proc.stdin.write(data)
        await proc.stdin.drain()
        proc.stdin.close()
        result = await _read(agent, proc.stdout, emit)
        code = await proc.wait()
        check(code == 0, f"Process exited with code {code}")
        return result
    finally:
        await _terminate(proc)
