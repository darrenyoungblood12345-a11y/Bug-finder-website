"""Start of a user's agent container: write the settings, then become the Hermes gateway.

The settings are written anew on every start, from the image and the container's environment,
for the default home and for every agent that is set up. So a change of the model, or of the
standing instructions in a new image, reaches existing agents the next time their container
starts, and the settings files are the image's again after every restart. Memory is never
touched here. The rest of Hermes' home is the user's own storage and is kept as it is: this
is not a way to clean a container that was taken over (remove its storage for that).
"""
import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import yaml  # noqa: E402

from common import CODE_FOLDERS, GATEWAY_PORT, HERMES_HOME, PROFILES, SetupError, agent_kind, gateway_config, install_agent_files, is_set_up, write_private  # noqa: E402


def main():
    key = os.environ.get("API_SERVER_KEY", "")
    if len(key) < 32 or not key.isalnum():
        raise SetupError("settings", "API_SERVER_KEY is missing or not a key")
    HERMES_HOME.mkdir(mode=0o700, parents=True, exist_ok=True)
    write_private(HERMES_HOME / "config.yaml", yaml.safe_dump(gateway_config(), sort_keys=False))
    # The listener is reachable from this container's private network only, where the one
    # other member is the agent door.
    write_private(
        HERMES_HOME / ".env",
        f"API_SERVER_ENABLED=true\nAPI_SERVER_KEY={key}\nAPI_SERVER_PORT={GATEWAY_PORT}\nAPI_SERVER_HOST=0.0.0.0\n",
    )
    homes = [HERMES_HOME]
    if PROFILES.is_dir():
        for agent_dir in sorted(PROFILES.iterdir()):
            kind = agent_kind(agent_dir.name)
            if kind is not None and is_set_up(agent_dir):
                install_agent_files(agent_dir, kind)
                homes.append(agent_dir)
    # Hermes runs code it finds in these folders of a home when it starts. An agent with only
    # its memory has no use for them, so whatever was put there does not run again.
    for home in homes:
        for folder in CODE_FOLDERS:
            target = home / folder
            if target.is_symlink() or target.is_file():
                target.unlink()
            elif target.is_dir():
                shutil.rmtree(target, ignore_errors=True)
    # Hermes reads the key from the file above. Neither secret stays in the environment, and
    # nothing Hermes starts is loaded from the user's storage (see the Dockerfile).
    env = {name: value for name, value in os.environ.items() if name not in ("API_SERVER_KEY", "AGENT_MODEL_TOKEN")}
    env.update({"HOME": "/tmp", "PYTHONNOUSERSITE": "1"})
    os.chdir("/tmp")
    os.execvpe("hermes", ["hermes", "gateway", "run"], env)


if __name__ == "__main__":
    try:
        main()
    except SetupError as error:
        print(f"[agent container] {error}", file=sys.stderr, flush=True)
        sys.exit(2)
