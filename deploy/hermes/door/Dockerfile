# The agent door: the only way into and out of the users' agent containers.
# Build it from the root of the repository:
#   docker build -f deploy/hermes/door/Dockerfile -t bugfinder-door:1 .
FROM node:22-slim
COPY src/hermes/door.ts src/hermes/door-main.ts /opt/bugfinder/door/
# The modes are set here and not taken from the checkout: one made with a strict umask has files
# that only their owner may read, and the user below is not that owner.
RUN chmod -R a+rX /opt/bugfinder
USER 10001:10001
WORKDIR /opt/bugfinder/door
ENTRYPOINT ["node", "/opt/bugfinder/door/door-main.ts"]
