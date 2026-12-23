"""Gives an agent the memory it had before it moved into this container. Safe to repeat.

    python import_memory.py [--fill-empty] <agent name> < memory.json

The input is one JSON object, {"MEMORY.md": "...", "USER.md": "..."}; a file may be left out.
Memory an agent already has here is never written over. What is brought is noted in the
agent's home, file by file: so the next import finishes one that was cut off, and one that was
finished is known as finished, whatever the agent has learned or dropped since.

An empty file that no note explains may be one the agent emptied, or one whose memory never
arrived. That is for a person to decide: --fill-empty says that it never arrived.

Prints {"written": [...]} when all of it is here now. Otherwise {"error": ...} and code 3:
    has_memory    Nothing was written. "state" is "already" (all of it was brought before),
                  "conflict" (the agent has other memory here), or "unclear" (it cannot be told
                  whether the files in "unclear" were brought before).
    partial       "missing" names what could not be written. Running it again brings the rest.
    write_failed  nothing could be written.
Every answer has a "version", so that the manager knows how far to believe it.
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
# Version 1 also noted files as written that it had only concluded to have been here once.
VERSION = 2
# What Hermes puts between the entries of a memory file.
BETWEEN_ENTRIES = "\u00a7"


class ImportStopped(SetupError):
    def __init__(self, code, message, **details):
        super().__init__(code, message)
        self.details = details


def digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def read_note(path):
    """The note of an earlier import: None when there is none, {} when it cannot be read."""
    try:
        note = json.loads(path.read_text(encoding="utf-8"))
        sure = note["version"] >= VERSION
        return {file: {"sha256": str(one["sha256"]), "written": one["written"] is True, "sure": sure} for file, one in note["files"].items()}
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


def shares_an_entry(path, wanted):
    """Whether something of what is brought is still in the file, so that it was brought before."""
    try:
        held = path.read_bytes().decode("utf-8", "replace")
    except FileNotFoundError:
        return False
    entries = [{entry.strip() for entry in text.split(BETWEEN_ENTRIES)} - {""} for text in (held, wanted)]
    return not entries[0].isdisjoint(entries[1])


def still_to_write(wanted, found, note, still_shares):
    """The files an import has yet to write, and those of which nobody can tell. None when the agent's own memory is in the way."""
    empty = all(state in ("missing", "blank") for state in found.values())
    if note is not None and all(file in note and note[file]["sha256"] == digest(text) for file, text in wanted.items()):
        # This same import was begun before. What it wrote belongs to the agent since then.
        todo = [file for file in wanted if not note[file]["written"] and found[file] != "same"]
        if any(found[file] == "other" for file in todo):
            return None
        return todo, [file for file in wanted if note[file]["written"] and not note[file]["sure"] and found[file] != "same" and not still_shares(file)]
    if all(found[file] == "same" for file in wanted):
        return [], []
    if empty:
        return list(wanted), []
    if note is not None:
        # Something else was brought before: the old home has changed since, or the note is damaged.
        return None
    # No note, but an older version of this script made none. It wrote the files in this order and
    # into an agent without memory. So one that is missing never arrived, or can be brought again
    # without harm, and the last one being here means that the first was too. An empty one says
    # nothing: the agent may have emptied it, or it was made when the import was cut off.
    first, last = list(wanted)[0], list(wanted)[-1]
    if found[last] != "same" and (found[first] != "same" or found[last] == "other"):
        return None
    return [file for file in wanted if found[file] == "missing"], [file for file in wanted if found[file] == "blank"]


def import_memory(name, files, fill_empty=False):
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
    seen = still_to_write(wanted, found, read_note(agent_dir / NOTE), lambda file: shares_an_entry(memories / file, wanted[file]))
    if seen is None:
        raise ImportStopped("has_memory", "the agent has other memory here", state="conflict")
    todo, unclear = seen
    if fill_empty:
        # What the agent has in a file is never written over, whatever is asked for.
        todo = [file for file in wanted if file in todo or (file in unclear and found[file] in ("missing", "blank"))]
        unclear = [file for file in unclear if file not in todo]
    if unclear:
        raise ImportStopped("has_memory", "it cannot be told whether all of the memory was brought before", state="unclear", unclear=unclear)

    note = {file: {"sha256": digest(text), "written": file not in todo} for file, text in wanted.items()}

    def save_note():
        write_private(agent_dir / NOTE, json.dumps({"version": VERSION, "files": note}) + "\n", durable=True)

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
        fill_empty = sys.argv[1:2] == ["--fill-empty"]
        names = sys.argv[2:] if fill_empty else sys.argv[1:]
        if len(names) != 1:
            raise SetupError("invalid_name", "one agent name is expected")
        try:
            given = json.loads(sys.stdin.read(4 * MAX_BYTES))
        except ValueError:
            raise SetupError("invalid_input", "the input is not JSON") from None
        say({"written": import_memory(names[0], given, fill_empty), "version": VERSION})
    except SetupError as error:
        say({"error": error.code, **getattr(error, "details", {}), "version": VERSION})
        print(f"[import memory] {error}", file=sys.stderr, flush=True)
        sys.exit(3)
