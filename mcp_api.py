import asyncio
import json
from pathlib import Path
import tempfile
import time
from typing import Literal

from mcp.server.fastmcp import Context, FastMCP, Image
from storage import bounded, check, filename
from wire import Remote
from image_io import Picture


def start(config):
    m = FastMCP("Agent Hub", log_level="WARNING")

    async def rpc(device, op, **args):
        async with Remote(config) as c:
            return await c.peer(device, op, **args)

    async def submit(device, op, files, local_paths, **args):
        ids = list(files or [])
        check(len(ids) + len(local_paths or []) <= 8, "At most eight attachments")
        async with Remote(config) as c:
            for name in local_paths or []:
                path = Path(name).expanduser()
                receipt = await c.send(device, path.name, bounded(path))
                ids.append(receipt["id"])
            return await c.peer(device, op, files=ids, **args)

    async def wait(device, op, id, timeout, offset=0, ctx=None):
        until = time.monotonic() + max(0, min(120, timeout))
        cursor = offset
        async with Remote(config) as c:
            while True:
                res = await c.peer(device, op, id=id, offset=cursor)
                if ctx and res["output"]:
                    await ctx.report_progress(res["offset"], message=res["output"])
                remaining = until - time.monotonic()
                if (
                    res["status"]["state"] not in ("running", "queued", "stopping")
                    or remaining <= 0
                ):
                    # Progress is optional on the client. Keep the response readable
                    # from the caller's original offset even if notifications are hidden.
                    if cursor != offset:
                        return await c.peer(device, op, id=id, offset=offset)
                    return res
                cursor = res["offset"]
                if not res["more"]:
                    await asyncio.sleep(min(0.5, remaining))

    def save(name, data):
        d = Path.home() / ".agent-hub" / "downloads"
        d.mkdir(mode=0o700, parents=True, exist_ok=True)
        dest = Path(tempfile.mkdtemp(dir=d)) / filename(name)
        dest.write_bytes(data)
        return str(dest)

    @m.tool()
    async def list_devices() -> list[dict]:
        """List paired computer IDs and their connection state."""
        async with Remote(config) as c:
            return await c.request("devices")

    @m.tool()
    async def capabilities(device: str, refresh: bool = False) -> dict:
        """Discover models, model_efforts, defaults, streaming, supports_steer, workspace and terminal commands."""
        return await rpc(device, "catalog", refresh=refresh)

    @m.tool()
    async def agent_spawn(
        device: str,
        agent: str,
        prompt: str,
        model: str | None = None,
        effort: str | None = None,
        files: list[str] | None = None,
        local_paths: list[str] | None = None,
    ) -> dict:
        """Start a subagent and return its stable task id immediately. Check capabilities
        for supported model and effort pairs. files are target temp IDs, local_paths are
        uploaded from this MCP host. Use agent_get with the returned id for live output.
        """
        return await submit(
            device,
            "agent.start",
            files,
            local_paths,
            agent=agent,
            prompt=prompt,
            model=model,
            effort=effort,
        )

    @m.tool()
    async def agent_list(device: str) -> list[dict]:
        """List recent and active subagent tasks on this device with their IDs."""
        return await rpc(device, "agent.list")

    @m.tool()
    async def agent_get(device: str, id: str, offset: int = 0) -> dict:
        """Read status, live output and final result by task id. Pass back the returned
        byte offset to read only new text. Drain pages while more is true. Check
        status.can_steer and status.turn_id before sending an in-flight instruction.
        """
        return await rpc(device, "agent.get", id=id, offset=offset)

    @m.tool()
    async def agent_steer(
        device: str,
        id: str,
        message: str,
        files: list[str] | None = None,
        local_paths: list[str] | None = None,
        expected_turn_id: str | None = None,
        priority: Literal["next", "now", "later"] | None = None,
    ) -> dict:
        """Add instructions to a running job if status.can_steer is true.
        Pass the latest status.turn_id as expected_turn_id to guard against stale
        requests. Attach target temp file IDs or MCP-local paths. Returns acceptance
        for the same task. Only Claude Code supports priority: check steer_priorities.
        'next' (default) waits for current tools and may start another turn, 'now'
        can interrupt work, 'later' queues the next turn. Omit priority for other
        agents. For Claude and agy, delivery=sent is still awaiting confirmation.
        Check status.last_steer_delivery before retrying. Resume after completion.
        """
        return await submit(
            device,
            "agent.steer",
            files,
            local_paths,
            id=id,
            message=message,
            expected_turn_id=expected_turn_id,
            priority=priority,
        )

    @m.tool()
    async def agent_wait(
        device: str, id: str, ctx: Context, timeout: int = 30, offset: int = 0
    ) -> dict:
        """Wait up to timeout seconds (max 120) and return an agent_get snapshot.
        Streams new public text via MCP progress if the caller provides a progress token.
        Timing out leaves the task running. Offset is the byte cursor from agent_get.
        """
        return await wait(device, "agent.get", id, timeout, offset, ctx)

    @m.tool()
    async def agent_stop(device: str, id: str) -> dict:
        """Request cancellation of a running subagent. Use agent_get to confirm termination."""
        return await rpc(device, "agent.stop", id=id)

    @m.tool()
    async def agent_resume(
        device: str,
        id: str,
        prompt: str,
        model: str | None = None,
        effort: str | None = None,
        files: list[str] | None = None,
        local_paths: list[str] | None = None,
    ) -> dict:
        """Continue a completed subagent session as a new task id. Omit model and
        effort to inherit prior selections. Attach target temp file IDs or MCP-local
        paths. For a running task use agent_steer where available.
        """
        return await submit(
            device,
            "agent.start",
            files,
            local_paths,
            parent=id,
            prompt=prompt,
            model=model,
            effort=effort,
        )

    @m.tool()
    async def delegate(
        device: str,
        agent: str,
        prompt: str,
        model: str | None = None,
        effort: str | None = None,
        files: list[str] | None = None,
        local_paths: list[str] | None = None,
        parent: str | None = None,
    ) -> dict:
        """Delegate to a subagent on another device. Inspect capabilities first.
        Specify model and effort explicitly when supported. Pick effort from
        model_efforts[model] or efforts. Omit unsupported effort. Supply remote
        temp IDs or local paths. Use a job ID as parent to resume with the same
        model and effort. Empty strings remove overrides; null inherits.
        """
        return await submit(
            device,
            "agent.start",
            files,
            local_paths,
            agent=agent,
            prompt=prompt,
            model=model,
            effort=effort,
            parent=parent,
        )

    @m.tool()
    async def start_terminal(device: str, command: str) -> dict:
        """Launch a registered terminal command in the background. Get valid command names from capabilities."""
        return await rpc(device, "terminal.start", command=command)

    @m.tool()
    async def list_jobs(device: str) -> list[dict]:
        """List persistent subagents and terminal IDs and their state."""
        return await rpc(device, "job.list")

    @m.tool()
    async def read_job(device: str, id: str, offset: int = 0) -> dict:
        """Read output at a byte offset. Returns status, output, next offset and final answer."""
        return await rpc(device, "job.read", id=id, offset=offset)

    @m.tool()
    async def wait_job(device: str, id: str, seconds: int = 30) -> dict:
        """Wait up to 120 seconds. Timing out leaves the job running."""
        return await wait(device, "job.read", id, seconds)

    @m.tool()
    async def stop_job(device: str, id: str) -> dict:
        """Request cancellation of an active Hub job by stable ID. Check read_job for completion."""
        return await rpc(device, "job.stop", id=id)

    @m.tool()
    async def send_file(device: str, path: str) -> dict:
        """Copy a local regular file to the target's temp. Returns verified SHA-256, file ID and target path."""
        p = Path(path).expanduser()
        async with Remote(config) as c:
            return await c.send(device, p.name, bounded(p))

    @m.tool()
    async def list_files(device: str) -> dict:
        """List received temp files and the device's published .agent-outbox files."""
        return await rpc(device, "file.list")

    @m.tool()
    async def fetch_file(device: str, name: str, target: str | None = None) -> dict:
        """Verify a file from .agent-outbox, then save locally or send it to another paired computer."""
        async with Remote(config) as c:
            data = await c.fetch(device, name)
            if target:
                return await c.send(target, name, data)
            return {"path": save(name, data)}

    @m.tool(structured_output=False)
    async def fetch_image(device: str, name: str):
        """Get a published screenshot from .agent-outbox. Inline originals up to 4 MiB."""
        async with Remote(config) as c:
            data = await c.fetch(device, name)
        ref = Picture.inspect(data)
        path = save(name, data)
        result = [json.dumps(dict(path=path, **ref.meta()))]
        if len(data) <= 4 * 1024**2:
            result.append(Image(data=data, format=ref.format))
        return result

    @m.tool()
    async def publish_file(path: str) -> dict:
        """Upload a file to the encrypted shared library accessible to all paired profiles."""
        p = Path(path).expanduser()
        async with Remote(config) as c:
            return await c.publish(p.name, bounded(p))

    @m.tool()
    async def list_library() -> list[dict]:
        """List file IDs, publishers, names, hashes and sizes in the shared library."""
        async with Remote(config) as c:
            return await c.shared()

    @m.tool()
    async def get_shared(id: str, device: str | None = None) -> dict:
        """Download a shared file locally or deliver to a specified computer's temp."""
        async with Remote(config) as c:
            name, data = await c.read_shared(id)
            if device:
                return await c.send(device, name, data)
            return {"path": save(name, data)}

    @m.tool()
    async def delete_shared(id: str) -> dict:
        """Remove a shared file published by this profile only."""
        check(len(id) == 32, "Invalid ID")
        async with Remote(config) as c:
            return await c.lib("delete", id=id)

    m.run(transport="stdio")
