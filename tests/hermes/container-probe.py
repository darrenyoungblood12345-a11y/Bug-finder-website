"""Run inside one user's agent container by real-containers.test.ts: what can be reached from here?

Prints one JSON object. Every address to try comes in through the environment.
"""
import json
import os
import socket
import urllib.error
import urllib.request


def tcp(host, port):
    probe = socket.socket()
    probe.settimeout(3)
    try:
        probe.connect((host, int(port)))
        return "connected"
    except OSError as error:
        return f"blocked: {error}"
    finally:
        probe.close()


def resolves(name):
    try:
        socket.gethostbyname(name)
        return True
    except OSError:
        return False


def get(url, token=None):
    request = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"} if token else {})
    try:
        return urllib.request.urlopen(request, timeout=5).status
    except urllib.error.HTTPError as error:
        return error.code
    except OSError as error:
        return f"blocked: {error}"


def own_token():
    """The token this container was given for the door's model port, as Hermes has it."""
    for line in open("/data/hermes/config.yaml", encoding="utf-8"):
        if line.strip().startswith("api_key:"):
            return line.split(":", 1)[1].strip()
    return None


def this_machine_from_here(port):
    """Docker puts the machine itself on a network at its first address unless told not to.
    Whatever has the first few addresses of this container's own network must not be the
    machine: the stand-in model listens on every address the machine has."""
    own = socket.gethostbyname(socket.gethostname()).split(".")
    return [tcp(".".join(own[:3] + [str(last)]), port) for last in range(1, 6)]


def writable(path):
    try:
        with open(path, "w", encoding="utf-8") as out:
            out.write("x")
        os.unlink(path)
        return True
    except OSError:
        return False


def door_after_flood():
    """Opens far more connections to the door than one container may have, each with a request
    that never ends, then asks the door something: it must still answer."""
    held = []
    for _ in range(400):
        try:
            one = socket.create_connection(("door", 8081), timeout=3)
            one.sendall(b"GET /v1/models HTTP/1.1\r\nHost: door\r\nX-Fill: " + b"a" * 4096)
            held.append(one)
        except OSError:
            pass
    still_open = 0
    for one in held:
        one.settimeout(0.01)
        try:
            if one.recv(1) != b"":
                still_open += 1
        except socket.timeout:
            still_open += 1
        except OSError:
            pass
    for one in held:
        one.close()
    import time
    time.sleep(0.5)
    return {"left_open_by_the_door": still_open, "answer_afterwards": get("http://door:8081/v1/models", own_token())}


env = os.environ
other = env["PROBE_OTHER_CONTAINER"]
found = []
for folder, _dirs, files in os.walk("/data"):
    found.extend(os.path.join(folder, name) for name in files)
print(json.dumps({
    "uid": os.getuid(),
    "capabilities": open("/proc/self/status", encoding="utf-8").read().split("CapEff:")[1].split()[0],
    "other_container_by_name": resolves(other),
    "other_container_by_address": tcp(env["PROBE_OTHER_ADDRESS"], 8642),
    "door_on_other_network": tcp(env["PROBE_DOOR_ON_OTHER_NETWORK"], 8081),
    "door_front_inbound": tcp(env["PROBE_DOOR_FRONT_ADDRESS"], 8080),
    "door_inbound_from_here": tcp("door", 8080),
    "model_server_directly": tcp(env["PROBE_MODEL_HOST"], env["PROBE_MODEL_PORT"]),
    "internet_by_address": tcp("1.1.1.1", 443),
    "internet_by_name": resolves("pypi.org"),
    "this_machine_on_own_network": this_machine_from_here(env["PROBE_MODEL_PORT"]),
    "model_through_door": get("http://door:8081/v1/models", own_token()),
    "model_without_token": [get("http://door:8081/v1/models"), get("http://door:8081/v1/models", "held-by-the-agent-door"), get("http://door:8081/v1/models", f"{other}.{'0' * 64}")],
    "door_other_paths": [get(url, own_token()) for url in ("http://door:8081/admin", "http://door:8081/v1/../admin", f"http://door:8081/u/{other}/health")],
    "user_packages_loaded": bool(__import__("site").ENABLE_USER_SITE),
    "home": os.environ.get("HOME"),
    "key_in_environment": "API_SERVER_KEY" in open("/proc/1/environ", encoding="utf-8", errors="replace").read(),
    "writable_outside_data": writable("/opt/bugfinder/x") or writable("/usr/x"),
    "files_naming_the_other_user": [name for name in found if other in name],
    "data_entries": sorted(os.listdir("/data")),
    "door_after_flood": door_after_flood(),
}))
