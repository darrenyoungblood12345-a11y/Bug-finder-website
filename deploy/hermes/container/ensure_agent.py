"""Makes sure one agent's home exists in this container and is set up. Safe to repeat.

    python ensure_agent.py <agent name>

Prints one line of JSON: {"created": true} for a new home, {"created": false} for one that
was there. The agent manager runs it with a name it has checked; it is checked again here.
"""
import json
import os
import shutil
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from common import MARKER, MEMORY_FILES, PROFILES, SetupError, agent_kind, install_agent_files, instructions_for, is_set_up, say, write_private  # noqa: E402


def ensure(name):
    kind = agent_kind(name)
    if kind is None:
        raise SetupError("invalid_name", "not an agent name")
    agent_dir = PROFILES / name
    if is_set_up(agent_dir):
        return False
    # Refused before anything is created: the other kind's instructions never stand in.
    instructions_for(kind)
    # A folder without the marker is what a creation that was cut short left behind. It was
    # never used and holds nothing to keep, so it is made anew, not finished.
    if agent_dir.is_symlink():
        agent_dir.unlink()
    elif agent_dir.exists():
        shutil.rmtree(agent_dir)
    try:
        done = subprocess.run(["hermes", "profile", "create", name, "--no-alias", "--no-skills"], capture_output=True, text=True, timeout=45, check=False)
    except subprocess.TimeoutExpired:
        raise SetupError("create_failed", "profile create took too long") from None
    if done.returncode != 0 or not agent_dir.is_dir() or agent_dir.is_symlink():
        raise SetupError("create_failed", f"profile create ended with code {done.returncode}: {done.stderr.strip()[-300:]}")
    # The new home is brought to a known state, and only then marked ready.
    install_agent_files(agent_dir, kind)
    for file in MEMORY_FILES:
        try:
            (agent_dir / "memories" / file).unlink()
        except FileNotFoundError:
            pass
    write_private(agent_dir / MARKER, json.dumps({"version": 2, "kind": kind}) + "\n")
    return True


if __name__ == "__main__":
    try:
        if len(sys.argv) != 2:
            raise SetupError("invalid_name", "one agent name is expected")
        say({"created": ensure(sys.argv[1])})
    except SetupError as error:
        say({"error": error.code})
        print(f"[ensure agent] {error}", file=sys.stderr, flush=True)
        sys.exit(3)
