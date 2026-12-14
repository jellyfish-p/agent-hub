"""Short-lived, atomic messages between Hub and independent local job runners."""

import asyncio
import time

from storage import atomic, check, load, token

ACK_TIMEOUT = 10


async def submit(directory, turn_id, prompt, images, summary, priority=None):
    """Cross the client/runner boundary without a network listener or a shared stdin."""
    key = token()
    pending = directory / ("pending-" + key)
    reply = directory / ("reply-" + key)
    deadline = time.monotonic() + ACK_TIMEOUT + 3
    atomic(
        pending,
        dict(
            turn=turn_id,
            prompt=prompt,
            images=images,
            priority=priority,
            summary=summary,
            deadline=deadline,
        ),
    )
    try:
        while True:
            if reply.exists():
                result = load(reply)
                check(result.get("accepted"), result.get("error", "Steer rejected"))
                return result
            st = load(directory / "status")
            if st.get("last_steer_id") == key:
                return dict(
                    accepted=True,
                    id=directory.name,
                    turn_id=turn_id,
                    steer_id=key,
                    delivery=st.get("last_steer_delivery", "confirmed"),
                    **({"priority": priority} if priority else {}),
                )
            if st["state"] != "running" and not reply.exists():
                raise ValueError(
                    "No active turn. Read the job before sending another message."
                )
            check(
                time.monotonic() < deadline,
                "Steer confirmation timed out. Check agent_get before retrying.",
            )
            await asyncio.sleep(0.05)
    finally:
        pending.unlink(missing_ok=True)
        reply.unlink(missing_ok=True)
