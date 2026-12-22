"""What the scripts in a user's agent container share.

Everything here runs inside the container, as the container's own unprivileged user, on that
one user's storage. Nothing in it is given by a person: the agent manager passes the model's
name and window in the container's environment, and agent names as arguments it has checked.
"""
import json
import os
import re
import tempfile
from pathlib import Path

import yaml

HERMES_HOME = Path(os.environ.get("HERMES_HOME", "/data/hermes"))
PROFILES = HERMES_HOME / "profiles"
# The standing instructions of both kinds of agent, copied into the image when it is built.
TEMPLATE = Path("/opt/bugfinder/template")
# Written into an agent's home once it is fully set up.
MARKER = ".bug-finder-agent"
AGENT_NAME = re.compile(r"^(bfp?)-[0-9a-f]{24}$")
MODEL_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$")
MEMORY_FILES = ("MEMORY.md", "USER.md")
# The agent door, by the name it has on this container's private network. It is the only
# address a container can reach, and it adds the model server's key itself.
DOOR_MODEL_URL = "http://door:8081/v1"
GATEWAY_PORT = 8642
# Settings of the shared listener: they belong to the container, never to one agent's home.
LISTENER_KEYS = re.compile(r"^\s*(?:export\s+)?API_SERVER_(?:ENABLED|KEY|PORT|HOST|CORS_ORIGINS|MODEL_NAME)\s*=")
# The only tool an agent gets is its own memory. `no_mcp` keeps MCP servers out as well.
TOOLSETS = {"api_server": ["memory", "no_mcp"]}


class SetupError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def agent_kind(name):
    match = AGENT_NAME.match(name) if isinstance(name, str) else None
    if match is None:
        return None
    return "personal" if match.group(1) == "bfp" else "project"


def model_settings():
    name = os.environ.get("AGENT_MODEL_NAME", "").strip()
    if not MODEL_NAME.match(name):
        raise SetupError("settings", "AGENT_MODEL_NAME is not a model name")
    try:
        window = int(os.environ.get("AGENT_MODEL_CONTEXT_TOKENS", ""))
    except ValueError:
        raise SetupError("settings", "AGENT_MODEL_CONTEXT_TOKENS is not a number") from None
    if window < 4096:
        raise SetupError("settings", "AGENT_MODEL_CONTEXT_TOKENS is too small")
    return {
        "provider": "custom",
        "default": name,
        "base_url": DOOR_MODEL_URL,
        # Not a key: the door replaces it with the real one on the way out.
        "api_key": "held-by-the-agent-door",
        "context_length": window,
    }


def gateway_config():
    """Settings of the container's default home, which the gateway runs from and nobody talks to."""
    return {"gateway": {"multiplex_profiles": True}, "model": model_settings(), "platform_toolsets": TOOLSETS}


def agent_config():
    """Settings of every agent: the model through the door, memory as the only tool, no background reviews."""
    return {
        "model": model_settings(),
        "platform_toolsets": TOOLSETS,
        "memory": {"nudge_interval": 0},
        "skills": {"creation_nudge_interval": 0},
    }


def write_private(path, text):
    """Replaces the file in one step, readable by this user only."""
    path = Path(path)
    handle, staged = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.")
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as out:
            out.write(text)
        os.chmod(staged, 0o600)
        os.replace(staged, path)
    except BaseException:
        try:
            os.unlink(staged)
        except FileNotFoundError:
            pass
        raise


def instructions_for(kind):
    source = TEMPLATE / ("SOUL.personal.md" if kind == "personal" else "SOUL.md")
    if not source.is_file():
        raise SetupError("instructions_missing", f"the image has no {source.name}")
    return source.read_text(encoding="utf-8")


def is_set_up(agent_dir):
    return (Path(agent_dir) / MARKER).is_file()


def clean_env(agent_dir):
    """An agent's home holds no listener settings and no key: the container has one of each."""
    env = Path(agent_dir) / ".env"
    try:
        current = env.read_text(encoding="utf-8")
    except FileNotFoundError:
        return
    kept = [line for line in current.split("\n") if not LISTENER_KEYS.match(line)]
    while kept and not kept[-1].strip():
        kept.pop()
    wanted = "\n".join(kept) + "\n"
    if wanted != current:
        write_private(env, wanted)


def install_agent_files(agent_dir, kind):
    """Puts the settings and the standing instructions into an agent's home. Its memory is not touched."""
    agent_dir = Path(agent_dir)
    write_private(agent_dir / "config.yaml", yaml.safe_dump(agent_config(), sort_keys=False))
    write_private(agent_dir / "SOUL.md", instructions_for(kind))
    clean_env(agent_dir)


def say(result):
    print(json.dumps(result), flush=True)
