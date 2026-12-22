"""Gives an agent the memory it had before it moved into this container. Safe to repeat.

    python import_memory.py <agent name> < memory.json

The input is one JSON object, {"MEMORY.md": "...", "USER.md": "..."}; a file may be left out.
Memory an agent already has here is never written over. What is brought is noted in the
agent's home, file by file: so the next import finishes one that was cut off, and one that was
finished is known as finished, whatever the agent has learned or dropped since.

Prints {"written": [...]} when all of it is here now. Otherwise {"error": ...} and code 3:
    has_memory    "state" is "already" (all of it was brought before) or "conflict" (the agent
                  has other memory here). Nothing was written.
    partial       "missing" names what could not be written. Running it again brings the rest.
    write_failed  nothing could be written.
"""
import hashlib
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from common import MEMORY_FILES, PROFILES, SetupError, agent_kind, is_set_up, say, write_private  # noqa: E402

# Hermes keeps a memory file to a few thousand characters. Anything far beyond is not one.
MAX_BYTES = 1_000_000
# In the agent's home: the digest of each file of the last import, and whether it was written.
NOTE = ".bug-finder-memory-import"


class ImportStopped(SetupError):
    def __init__(self, code, message, **details):
        super().__init__(code, message)
        self.details = details


def digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def read_note(path):
    """The note of an earlier import: None when there is none, {} when it cannot be read."""
    try:
        files = json.loads(path.read_text(encoding="utf-8"))["files"]
        return {file: {"sha256": str(one["sha256"]), "written": one["written"] is True} for file, one in files.items()}
    except FileNotFoundError:
        return None
    except (ValueError, KeyError, TypeError, AttributeError):
        return {}


def look(path, wanted):
    """What an agent has in a memory file: "missing", "blank", "same" as what is brought, or "other"."""
    try:
        held = path.read_bytes().strip()
    except FileNotFoundError:
        return "missing"
    if not held:
        return "blank"
    return "same" if wanted is not None and held == wanted.encode("utf-8").strip() else "other"


def still_to_write(wanted, found, note):
    """The files an import has yet to write. None when the agent's own memory is in the way."""
    empty = all(state in ("missing", "blank") for state in found.values())
    if note is not None and {file: one["sha256"] for file, one in note.items()} == {file: digest(text) for file, text in wanted.items()}:
        # This same import was begun before. What it wrote belongs to the agent since then.
        todo = [file for file in wanted if not note[file]["written"] and found[file] != "same"]
        return None if any(found[file] == "other" for file in todo) else todo
    if all(found[file] == "same" for file in wanted):
        return []
    if empty:
        return list(wanted)
    if note is not None:
        # Something else was brought before: the old home has changed since, or the note is damaged.
        return None
    # No note, but an older version of this script made none. It wrote the files in this order,
    # into an agent without memory, and never an empty one. So the last file being here means
    # that all of them were, and the first alone that it was cut off.
    first, last = list(wanted)[0], list(wanted)[-1]
    if found[last] == "same" or (found[first] == "same" and found[last] == "blank"):
        return []
    if found[first] == "same" and found[last] == "missing":
        return [last]
    return None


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
    wanted = {file: files[file] for file in MEMORY_FILES if files.get(file, "").strip()}
    if not wanted:
        return []
    memories = agent_dir / "memories"
    found = {file: look(memories / file, wanted.get(file)) for file in MEMORY_FILES}
    todo = still_to_write(wanted, found, read_note(agent_dir / NOTE))
    if todo is None:
        raise ImportStopped("has_memory", "the agent has other memory here", state="conflict")

    note = {file: {"sha256": digest(text), "written": file not in todo} for file, text in wanted.items()}

    def save_note():
        write_private(agent_dir / NOTE, json.dumps({"version": 1, "files": note}) + "\n", durable=True)

    written = []
    try:
        # Noted before the first file is touched, and again after each: wherever this is cut
        # off, the next import can tell what it has yet to bring from what the agent wrote.
        save_note()
        if todo:
            memories.mkdir(mode=0o700, exist_ok=True)
        for file in todo:
            write_private(memories / file, wanted[file], durable=True)
            note[file]["written"] = True
            written.append(file)
            save_note()
    except OSError as error:
        missing = [file for file in wanted if not note[file]["written"]]
        if missing and len(missing) == len(wanted):
            raise ImportStopped("write_failed", f"nothing could be written: {error}") from None
        if missing:
            raise ImportStopped("partial", f"not everything could be written: {error}", written=written, missing=missing) from None
        # All of it is here. Only the note is not up to date, and the next import sees that.
    if not todo:
        raise ImportStopped("has_memory", "the memory was brought here before", state="already")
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
        say({"error": error.code, **getattr(error, "details", {})})
        print(f"[import memory] {error}", file=sys.stderr, flush=True)
        sys.exit(3)
