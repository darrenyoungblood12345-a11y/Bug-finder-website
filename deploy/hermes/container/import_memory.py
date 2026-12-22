"""Gives an agent the memory it had before it moved into this container.

    python import_memory.py <agent name> < memory.json

The input is one JSON object, {"MEMORY.md": "...", "USER.md": "..."}; a file may be left out.
An agent that already has memory here keeps it: the import is refused, so running a move
twice never overwrites what an agent has learned since. Prints {"written": [...]}.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from common import MEMORY_FILES, PROFILES, SetupError, agent_kind, is_set_up, say, write_private  # noqa: E402

# Hermes keeps a memory file to a few thousand characters. Anything far beyond is not one.
MAX_BYTES = 1_000_000


def import_memory(name, files):
    if agent_kind(name) is None:
        raise SetupError("invalid_name", "not an agent name")
    agent_dir = PROFILES / name
    if not is_set_up(agent_dir):
        raise SetupError("not_set_up", "the agent is not set up in this container")
    if not isinstance(files, dict) or any(key not in MEMORY_FILES or not isinstance(value, str) for key, value in files.items()):
        raise SetupError("invalid_input", "the input is not a set of memory files")
    if any(len(value.encode("utf-8")) > MAX_BYTES for value in files.values()):
        raise SetupError("invalid_input", "a memory file is too large")
    memories = agent_dir / "memories"
    for file in MEMORY_FILES:
        try:
            if (memories / file).read_text(encoding="utf-8").strip():
                raise SetupError("has_memory", "the agent already has memory here")
        except FileNotFoundError:
            pass
    memories.mkdir(mode=0o700, exist_ok=True)
    written = []
    for file in MEMORY_FILES:
        if files.get(file, "").strip():
            write_private(memories / file, files[file])
            written.append(file)
    return written


if __name__ == "__main__":
    try:
        if len(sys.argv) != 2:
            raise SetupError("invalid_name", "one agent name is expected")
        try:
            given = json.loads(sys.stdin.read(4 * MAX_BYTES))
        except ValueError:
            raise SetupError("invalid_input", "the input is not JSON") from None
        say({"written": import_memory(sys.argv[1], given)})
    except SetupError as error:
        say({"error": error.code})
        print(f"[import memory] {error}", file=sys.stderr, flush=True)
        sys.exit(3)
