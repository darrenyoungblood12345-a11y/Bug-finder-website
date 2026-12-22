"""Reads what the stats page shows of one user's storage: how much is in it, and the memory
of the agents named.

    python read_stats.py <agent name> [<agent name> ...]

It only reads. It runs in the user's own container when that is running, and otherwise in a
short-lived one that has the storage read-only and no network. Prints one line of JSON:

    {"used_kb": 1520, "agents": {"<name>": {"set_up": true, "memory": {"MEMORY.md": {"text": "...", "truncated": false}, "USER.md": null}}}}

A memory file that is not there is null. Only a plain file in the agent's own `memories`
folder is read: a link, in the place of the file or of a folder on the way to it, is not
followed, so that nothing else in the container can be made to show up as "memory".
"""
import os
import stat
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from common import HERMES_HOME, MEMORY_FILES, PROFILES, SetupError, agent_kind, is_set_up, say  # noqa: E402

# Hermes keeps a memory file to a few thousand characters. What is read is cut here, so that
# the answer stays small whatever is in the file.
MAX_BYTES = 8192
MAX_AGENTS = 32
# The whole of the user's storage: /data, which Hermes' home is in.
STORAGE = str(HERMES_HOME.parent)
NOFOLLOW_DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
NOFOLLOW_FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC


def used_kb():
    """The size of the whole storage, as the cap measures it."""
    try:
        out = subprocess.run(["du", "-sk", STORAGE], capture_output=True, text=True, timeout=45, check=False).stdout
        return int(out.split()[0])
    except (OSError, ValueError, IndexError, subprocess.TimeoutExpired):
        raise SetupError("not_measured", "the storage could not be measured") from None


def clean(text):
    """Text for a page: line breaks and tabs stay, other control characters do not."""
    return "".join(ch if ch in "\n\t" or (ch >= " " and ch != "\x7f") else "\ufffd" for ch in text)


def read_memory(name, file):
    """The file's text, or None when there is no such plain file."""
    opened = []
    try:
        folder = os.open(str(PROFILES), NOFOLLOW_DIR)
        opened.append(folder)
        for part in (name, "memories"):
            folder = os.open(part, NOFOLLOW_DIR, dir_fd=folder)
            opened.append(folder)
        handle = os.open(file, NOFOLLOW_FILE, dir_fd=folder)
        opened.append(handle)
        if not stat.S_ISREG(os.fstat(handle).st_mode):
            return None
        raw = os.read(handle, MAX_BYTES + 1)
    except OSError:
        return None
    finally:
        for fd in opened:
            os.close(fd)
    truncated = len(raw) > MAX_BYTES
    return {"text": clean(raw[:MAX_BYTES].decode("utf-8", errors="replace")), "truncated": truncated}


def read_stats(names):
    if not 1 <= len(names) <= MAX_AGENTS or any(agent_kind(name) is None for name in names):
        raise SetupError("invalid_name", "between 1 and %d agent names are expected" % MAX_AGENTS)
    agents = {}
    for name in names:
        set_up = is_set_up(PROFILES / name) and not (PROFILES / name).is_symlink()
        agents[name] = {"set_up": set_up, "memory": {file: read_memory(name, file) if set_up else None for file in MEMORY_FILES}}
    return {"used_kb": used_kb(), "agents": agents}


if __name__ == "__main__":
    try:
        say(read_stats(sys.argv[1:]))
    except SetupError as error:
        say({"error": error.code})
        print(f"[read stats] {error}", file=sys.stderr, flush=True)
        sys.exit(3)
