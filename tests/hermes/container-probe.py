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


def get(url):
    try:
        return urllib.request.urlopen(url, timeout=5).status
    except urllib.error.HTTPError as error:
        return error.code
    except OSError as error:
        return f"blocked: {error}"


def writable(path):
    try:
        with open(path, "w", encoding="utf-8") as out:
            out.write("x")
        os.unlink(path)
        return True
    except OSError:
        return False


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
    "model_through_door": get("http://door:8081/v1/models"),
    "door_other_paths": [get("http://door:8081/admin"), get("http://door:8081/v1/../admin"), get(f"http://door:8081/u/{other}/health")],
    "key_in_environment": "API_SERVER_KEY" in open("/proc/1/environ", encoding="utf-8", errors="replace").read(),
    "writable_outside_data": writable("/opt/bugfinder/x") or writable("/usr/x"),
    "files_naming_the_other_user": [name for name in found if other in name],
    "data_entries": sorted(os.listdir("/data")),
}))
