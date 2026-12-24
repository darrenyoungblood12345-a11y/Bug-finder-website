# The image every user's agent container runs from: Hermes Agent, the standing instructions
# of both kinds of agent, and the small scripts in this directory. Build it from
# deploy/hermes, so that the instructions are part of what is sent to Docker:
#   docker build -f container/Dockerfile -t bugfinder-agent:0.19.0 .
FROM python:3.12-slim

# The version the site was written and tested against. Change it only together with the tests.
ARG HERMES_VERSION=0.19.0
# Behind a proxy that re-signs TLS, pass its CA bundle: --secret id=pip_ca,src=/path/to/ca.crt
RUN --mount=type=secret,id=pip_ca,required=false \
    if [ -s /run/secrets/pip_ca ]; then export PIP_CERT=/run/secrets/pip_ca; fi; \
    pip install --no-cache-dir "hermes-agent==${HERMES_VERSION}" aiohttp

# Hermes never runs as root here. The numbers are fixed, so the storage a container leaves
# behind has the same owner on every start, and /data belongs to that owner from the first.
RUN groupadd --gid 10001 agent \
    && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /data agent \
    && mkdir /data && chown 10001:10001 /data && chmod 700 /data

COPY container/common.py container/entrypoint.py container/ensure_agent.py container/import_memory.py container/read_stats.py /opt/bugfinder/bin/
COPY SOUL.md SOUL.personal.md /opt/bugfinder/template/
# The modes are set here and not taken from the checkout: one made with a strict umask has files
# that only their owner may read, and the user below is not that owner.
RUN chmod -R a+rX /opt/bugfinder

# Nothing that runs here is loaded from the user's storage: Python does not look for packages
# in a home directory, and the home and working directory are the scratch space in memory,
# which is empty at every start. Only Hermes' own home is on the storage.
ENV HERMES_HOME=/data/hermes \
    HOME=/tmp \
    PYTHONNOUSERSITE=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1
USER 10001:10001
WORKDIR /tmp
ENTRYPOINT ["python", "-I", "/opt/bugfinder/bin/entrypoint.py"]
