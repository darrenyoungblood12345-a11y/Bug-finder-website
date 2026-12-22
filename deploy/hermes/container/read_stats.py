"""Reads what the stats page shows of one user's storage: how much is in it, and the memory
of the agents named.

    python read_stats.py <agent name> [<agent name> ...]

It only reads. It runs in the user's own container when that is running, and otherwise in a
short-lived one that has the storage read-only and no network. Prints one line of JSON:

    {"used_kb": 1520, "at_least_kb": null, "agents": {"<name>": {"set_up": true, "memory": {"MEMORY.md": {"text": "...", "truncated": false}, "USER.md": null}}}}

`used_kb` is the whole storage, and null when not all of it could be measured. What was
counted is then `at_least_kb`, or null when nothing was. `agents` is null when a home or a
memory file is there and cannot be read. Neither of the two takes the other with it.

A memory file that is not there is null. Only a plain file in the agent's own `memories`
folder is read: a link, in the place of the file or of a folder on the way to it, is not
followed, so that nothing else in the container can be made to show up as "memory".

The manager ends this script after STATS_SECONDS (from the environment). Measuring stops a
second before that, so that the memory is still printed.
"""
import errno
import os
import re
import stat
import subprocess
import sys
import time

STARTED = time.monotonic()

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from common import HERMES_HOME, MARKER, MEMORY_FILES, PROFILES, SetupError, agent_kind, say  # noqa: E402

# Hermes keeps a memory file to a few thousand characters. What is read is cut here, so that
# the answer stays small whatever is in the file.
MAX_BYTES = 8192
MAX_AGENTS = 32
# The whole of the user's storage: /data, which Hermes' home is in.
STORAGE = str(HERMES_HOME.parent)
NOFOLLOW_DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
NOFOLLOW_FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC


# How a path fails to open when what is looked for is not there: nothing, or something else in its
# place (a link, a socket). Any other failure means that it could not be found out.
ABSENT = (errno.ENOENT, errno.ENOTDIR, errno.ELOOP, errno.ENXIO)
# For a manager that does not say how long it gives: less than a page waits.
DEFAULT_SECONDS = 9


def tell(text):
    """One line for the manager's log."""
    print(f"[read stats] {text}", file=sys.stderr, flush=True)


def seconds_to_measure():
    given = os.environ.get("STATS_SECONDS", "")
    limit = int(given) if re.fullmatch(r"[0-9]{1,3}", given) else DEFAULT_SECONDS
    return max(0.5, limit - 1 - (time.monotonic() - STARTED))


def measure():
    """The size of the whole storage as the cap measures it, or else the least there is.

    A `du` that cannot read a part prints what it could count and fails. That number must
    never pass for the size of the storage.
    """
    try:
        done = subprocess.run(["du", "-sk", STORAGE], capture_output=True, encoding="utf-8", errors="replace", timeout=seconds_to_measure(), check=False)
    except subprocess.TimeoutExpired:
        tell("the storage could not be measured in time")
        return {"used_kb": None, "at_least_kb": None}
    except OSError as error:
        tell(f"du could not be run: {error.strerror}")
        return {"used_kb": None, "at_least_kb": None}
    found = re.match(r"([0-9]+)\s", done.stdout)
    counted = int(found.group(1)) if found else None
    if done.returncode == 0 and counted is not None:
        return {"used_kb": counted, "at_least_kb": None}
    said = (done.stderr.strip().splitlines() or ["it said nothing"])[0]
    tell(f"du ended with code {done.returncode}: {said}")
    return {"used_kb": None, "at_least_kb": counted}


def clean(text):
    """Text for a page: line breaks and tabs stay, other control characters do not."""
    return "".join(ch if ch in "\n\t" or (ch >= " " and ch != "\x7f") else "\ufffd" for ch in text)


def set_up(name):
    """Whether the agent's home is there and finished. A link in its place is not a home."""
    home = PROFILES / name
    try:
        return stat.S_ISDIR(os.lstat(home).st_mode) and stat.S_ISREG(os.stat(home / MARKER).st_mode)
    except OSError as error:
        if error.errno in ABSENT:
            return False
        raise


def read_memory(name, file):
    """The file's text, or None when there is no such plain file. Raises when it is there and cannot be read."""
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
    except OSError as error:
        if error.errno in ABSENT:
            return None
        raise
    finally:
        for fd in opened:
            os.close(fd)
    truncated = len(raw) > MAX_BYTES
    return {"text": clean(raw[:MAX_BYTES].decode("utf-8", errors="replace")), "truncated": truncated}


def read_agents(names):
    """What each agent remembers. None when that could not be read: it must not look like an agent without a memory."""
    agents = {}
    try:
        for name in names:
            there = set_up(name)
            agents[name] = {"set_up": there, "memory": {file: read_memory(name, file) if there else None for file in MEMORY_FILES}}
    except OSError as error:
        tell(f"the memory of the agents could not be read: {error.strerror}")
        return None
    return agents


def read_stats(names):
    if not 1 <= len(names) <= MAX_AGENTS or any(agent_kind(name) is None for name in names):
        raise SetupError("invalid_name", "between 1 and %d agent names are expected" % MAX_AGENTS)
    agents = read_agents(names)
    return {**measure(), "agents": agents}


if __name__ == "__main__":
    try:
        say(read_stats(sys.argv[1:]))
    except SetupError as error:
        say({"error": error.code})
        tell(error)
        sys.exit(3)
