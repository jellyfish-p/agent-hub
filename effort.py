"""Translate the common model and effort fields into each agent's native controls."""

import asyncio
import re

from storage import check

TOKEN = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}")
CLAUDE_LEVELS = ["low", "medium", "high", "xhigh", "max"]


def levels(values):
    out = []
    for item in values or []:
        if isinstance(item, dict):
            item = item.get("effort")
        if isinstance(item, str) and TOKEN.fullmatch(item) and item not in out:
            out.append(item)
    return out


def codex_options(catalog):
    models, supported, defaults = [], {}, {}
    for item in catalog.get("models", []):
        if item.get("visibility", "list") != "list" or not item.get("slug"):
            continue
        name = item["slug"]
        models.append(name)
        if "supported_reasoning_levels" in item:
            available = levels(item["supported_reasoning_levels"])
            supported[name] = available
            if item.get("default_reasoning_level") in available:
                defaults[name] = item["default_reasoning_level"]
    return dict(
        models=models,
        source="bundled",
        model_efforts=supported,
        model_defaults=defaults,
        efforts=levels(v for values in supported.values() for v in values),
    )


def claude_options(help_text, models):
    if "--effort" not in help_text:
        return {"efforts": []}
    detail = help_text.split("--effort", 1)[1].split("\n  -", 1)[0][:400]
    choices = [level for level in CLAUDE_LEVELS if re.search(rf"\b{level}\b", detail)]
    if len(choices) < 2:
        choices = ["low", "medium", "high"]
    return dict(
        efforts=choices,
        model_efforts={name: claude_model_levels(name, choices) for name in models},
    )


def claude_model_levels(model, choices):
    # Old, pinned model IDs can expose fewer effort levels than today's aliases.
    if re.search(r"(opus|sonnet)-4[-.]6\b", model):
        return [v for v in choices if v != "xhigh"]
    if re.search(
        r"(haiku-4|(?:opus|sonnet)-4(?:$|[-.](?:[012345]|20\d{6})\b)|claude-3)", model
    ):
        return []
    return choices


def opencode_options(names, help_text):
    models, variants = [], {}
    for entry in names:
        name, _, variant = entry.strip().partition("#")
        if not name:
            continue
        if name not in models:
            models.append(name)
        if variant and TOKEN.fullmatch(variant):
            variants.setdefault(name, []).append(variant)
    # Older run commands expose --variant. Current model selectors use #variant.
    mode = "flag" if "--variant" in help_text else "suffix"
    choices = levels(
        [*CLAUDE_LEVELS, *(x for items in variants.values() for x in items)]
    )
    return dict(
        models=models,
        source="catalog",
        efforts=choices,
        model_efforts=variants,
        variant_mode=mode,
        effort_source="variant candidates",
    )


def ollama_options(details):
    by_model, defaults, wire = {}, {}, {}
    for model, detail in details.items():
        thinking = detail.get("thinking") or {}
        controls = {}
        for v in thinking.get("values", []):
            if isinstance(v, bool):
                controls["on" if v else "off"] = v
            elif isinstance(v, str) and TOKEN.fullmatch(v):
                controls[v] = v
        if list(controls.values()) == [False]:
            controls = {}
        by_model[model] = list(controls)
        wire[model] = controls
        for k, value in controls.items():
            if value == thinking.get("default"):
                defaults[model] = k
    return dict(
        model_efforts=by_model,
        model_defaults=defaults,
        think_values=wire,
        efforts=levels(k for vs in by_model.values() for k in vs),
    )


async def ollama_details(session, url, names):
    limit = asyncio.Semaphore(4)
    details = {}

    async def get(name):
        async with limit:
            try:
                async with session.post(
                    url + "/api/show", json={"model": name}, allow_redirects=False
                ) as response:
                    response.raise_for_status()
                    obj = await response.json()
                    thinking = obj.get("thinking")
                    if isinstance(thinking, dict) and isinstance(
                        thinking.get("values"), list
                    ):
                        details[name] = {"thinking": thinking}
            except Exception:
                return

    # Don't delay client registration indefinitely if the local API is busy.
    try:
        async with asyncio.timeout(5):
            await asyncio.gather(*(get(name) for name in names))
    except TimeoutError:
        pass
    return ollama_options({name: details.get(name, {}) for name in names})


def resolve(agent, entry, args, prior=None):
    """Unset inherits a parent or local preset. An explicit empty string removes the Hub override."""
    base = (
        prior
        if prior is not None
        else {
            "model": entry.get("default_model", ""),
            "effort": entry.get("default_effort", ""),
        }
    )
    model, effort = args.get("model"), args.get("effort")
    if model is None:
        model = base.get("model", "")
    if agent == "agy" and isinstance(model, str):
        # Also accept an exact variant ID copied from 'agy models'.
        name, _, suffix = model.rpartition("-")
        if name and suffix in entry.get("model_efforts", {}).get(name, []):
            check(
                effort in (None, "", suffix), "Conflicting agy model variant and effort"
            )
            model, effort = name, suffix
    if effort is None:
        effort = base.get("effort", "") if model == base.get("model", "") else ""
    check(
        isinstance(model, str)
        and len(model) <= 160
        and not model.startswith("-")
        and all(c.isalnum() or c in "._-:/@[]" for c in model),
        "Invalid model ID",
    )
    check(
        isinstance(effort, str) and (not effort or TOKEN.fullmatch(effort)),
        "Invalid effort",
    )
    if agent == "ollama":
        check(model in entry.get("models", []), "Choose an installed Ollama model")
    if not effort:
        return model, ""
    if agent == "opencode":
        check(model, "OpenCode variants require an explicit provider/model")
    choices = entry.get("model_efforts", {}).get(model, entry.get("efforts", []))
    if agent == "claude":
        choices = claude_model_levels(model, choices)
    allowed = ", ".join(choices) or "only client default"
    check(
        effort in choices,
        f"Unsupported effort {effort!r} for {agent}/{model or 'default'}. Available: {allowed}",
    )
    return model, effort
