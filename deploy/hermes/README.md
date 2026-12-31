# Hermes agents

In live mode the website can use [Hermes Agents](https://github.com/NousResearch/hermes-agent)
of two kinds. Each agent is its own Hermes profile, with its own home directory and memory:

- A **project agent** answers in the assistant of one project. Every (user, project) pair has
  its own.
- A **personal agent** answers in the "Personal agent" section, about all of one user's
  projects. Every user has one. It is separate from that user's project agents: neither kind
  sees the other's memory.

This directory holds what the operator needs to set that up. Agents are kept apart in one of two
ways: as Hermes profiles under one account (the default, described first), or with one
container per user (see [One container per user](#one-container-per-user)), which is the one
to use before people you do not know can sign in. Without agents the project assistant
talks to the model directly, the personal agent section answers from the records, and in
fixture mode both answer from the records.

Project agents were run against Hermes Agent 0.19.0 with a stand-in model server
(`tests/hermes/real-hermes.test.ts`, run with `REAL_HERMES_BIN=/path/to/hermes`). They have not
been run against a real model yet. Personal agents use the same code and routes, but have only
been tested against stand-ins for Hermes so far.

## How it works

```
website ── PUT /v1/agents/<name> ──────► agent manager (src/hermes/manager-main.ts)
   │                                       └─ runs: hermes profile create <name> --clone-from <template> --no-alias
   ├── POST /p/<name>/v1/runs ──────────► Hermes gateway ──► your model server
   ├── GET  /p/<name>/v1/runs/<id>           (wait for the answer)
   ├── POST /p/<name>/v1/runs/<id>/stop      (when the wait is given up)
   └── DELETE /p/<name>/api/sessions/<id>    (afterwards)
```

- A project agent's name is `bf-` plus 24 hex characters, derived on the website from the user
  id and project id after the website has checked that the project belongs to the user. A
  personal agent's name is `bfp-` plus 24 hex characters, derived from the id of the signed-in
  user. A user never sees, sends or chooses a name.
- The **agent manager** is the only thing that creates agent homes. It accepts one request,
  "make sure the agent with this name exists", and runs one fixed command. It then writes the
  template's `config.yaml` and standing instructions into the new home itself, removes any memory that
  was copied from the template, cleans the home's `.env` and marks the home ready. It can not
  read, list or delete homes, and the website gets no shell, no file access and no `hermes`
  command on the agent host.
- Both kinds are copied from the same template and get the same settings. Only the standing
  instructions differ: a `bf-` home gets the template's `SOUL.md`, and a `bfp-` home gets the
  template's `SOUL.personal.md`, saved in the home as `SOUL.md`. The kind of the name decides
  this and nothing else in a request can. If the template has no `SOUL.personal.md`, the
  manager refuses to create a personal agent; it never uses the project instructions instead.
- The website sends the current records with every question: those of the project to a project
  agent, and those of all the user's projects to a personal agent. The agent's memory is
  for the user's preferences and working context only; the records stay the history of what
  happened, and citations in an answer are still checked against the user's records.
- Every question is a fresh Hermes run with its own session, so the agent always starts from
  its current memory. When the run is over the website deletes that session, so the records
  sent with a question are not kept in the agent's session store. The memory notes stay, and
  so do Hermes's own logs (see below).
- Before every question the website checks two things and refuses to ask if either fails:
  that the gateway keeps agents apart (a name that is no agent must get 404), and that
  Hermes reports the memory tool and no other for the agent.
- One question at a time is sent to an agent, so its home has a single writer. A question
  that runs out of time is stopped on the agent host, and the next question waits until
  Hermes confirms the stop (or two minutes pass). The limits of this are listed below.
- If the agent, the gateway, the manager or the model is unavailable, or the agent answers
  with nothing, the user gets an outage notice and an answer from the records. Nothing falls
  back to another model or service.

## Set-up on the agent host

Use one dedicated, unprivileged account for Hermes and the agent manager, and keep its Hermes
home private to it.

1. Install Hermes Agent, plus `aiohttp` for its API server. Tested with
   `pip install hermes-agent==0.19.0 aiohttp` in a virtual environment.
2. Default home (`~/.hermes` unless `HERMES_HOME` is set): copy `gateway-config.yaml` to
   `config.yaml` and `gateway.env.example` to `.env`, then fill in the model address and the
   API key. `chmod 600` the `.env`. Keep `multiplex_profiles: true` and the
   `platform_toolsets` block exactly as they are.
3. Create the template that every agent is copied from:
   ```
   hermes profile create bugfinder-template --no-alias --no-skills
   ```
   Then copy `template-config.yaml` to `profiles/bugfinder-template/config.yaml`, and `SOUL.md`
   and `SOUL.personal.md` to `profiles/bugfinder-template/` under the same names, and fill in
   the model address. Never chat with the template or with the default home.
4. Start the gateway and keep it running: `hermes gateway run`. Check it with
   `curl http://127.0.0.1:8642/health`.
5. Start the agent manager from a checkout of this repository, as the same account and with
   the same `HERMES_HOME`: `npm run start:agents`. It needs `AGENT_MANAGER_SECRET` and reads
   `HERMES_HOME`, `HERMES_BIN` and `HERMES_TEMPLATE_PROFILE` (see the main README), from the
   environment or from `.env` in the checkout.
6. On the website, set `HERMES_BASE_URL`, `HERMES_API_KEY`, `AGENT_MANAGER_URL` and
   `AGENT_MANAGER_SECRET`, and restart it. The assistant page of a project then says that the
   user's agent will be set up with the first question (or, once it exists, that it is
   available). It checks the gateway, that project's agent and, for an agent that does not
   exist yet, the agent manager's health route; it never creates an agent itself. If the page
   says the agent host is reachable but the agent is not ready, check the agent manager.

An agent's home is created the first time its user asks a question in that project (for a
personal agent: in the "Personal agent" section), and it starts with an empty memory.

### Adding personal agents to an existing install

1. On the agent host, update the checkout the agent manager runs from. It then contains
   `deploy/hermes/SOUL.personal.md`.
2. From the root of that checkout and as the Hermes account, copy the file into the template
   profile, next to the `SOUL.md` that is there already:
   ```
   cp deploy/hermes/SOUL.personal.md "${HERMES_HOME:-$HOME/.hermes}/profiles/bugfinder-template/"
   ```
3. Restart the agent manager. Until then the older version keeps running, which does not know
   personal agents and refuses their names. The gateway needs no change.
4. Update and restart the website.

Existing project agents, their names and their memory are not touched. Until steps 1 to 3 are
done, project agents keep working and a user without a personal agent is told that theirs is
not available. The manager logs a warning at start when the file is missing. With the manager
secret, `GET /v1/health/personal` on the manager answers `{"ok":true}` once personal agents can
be created; `GET /v1/health` is about project agents only.

## One container per user

Hermes describes itself as a single-tenant personal agent, and its security notes say that
profiles are not tenants: every profile under one account is in reach of every other, and
keeping users apart takes separate accounts or containers. The set-up above keeps the users'
agents apart by Hermes's own conventions and by giving them no tool but memory. That is fine
while you trust everyone who can sign in. Before people you do not know use the site, switch
to this one.

With `AGENT_ISOLATION=containers` every user gets a Docker container of their own, which
holds all of that user's agents (the personal one and one per project) and nobody else's.
The default is `AGENT_ISOLATION=profiles`, the set-up above, so updating the code changes
nothing until you set it.

```
website ── PUT /v1/users/<user>/agents/<name> ─► agent manager ── docker ──► starts the user's container
   │
   └── /u/<user>/p/<name>/v1/runs ... ─► agent door ─► user A's container (Hermes, A's agents, A's storage)
        (127.0.0.1:8643)                    │   ▲  └─► user B's container (Hermes, B's agents, B's storage)
                                            │   └──── model requests from the containers
                                            └───────► your model server
```

- A user's container is named `bfu-` plus 24 hex characters, derived on the website from the
  id of the signed-in user. As with agent names, a user never sees, sends or chooses it.
- Each container has **its own storage** (a folder under `AGENT_DATA_DIR` that no other
  container is given), **its own key** (derived from `HERMES_AGENT_KEY_SECRET` and the
  container's name, so one user's key opens nothing of another's) and **its own private
  network** with no way out, on which the machine itself has no address either. It runs as an
  unprivileged user, with a read-only system, no Linux capabilities and limits on memory, CPU
  and processes.
- The **agent door** is one more small container, and the only member of every user's network
  besides that user's container. It passes the website's requests to the container they name
  and to nothing else, and it passes the containers' model requests to the one model server
  in `MODEL_BASE_URL`. The door adds the model server's key itself, so no agent container
  holds it. A container can reach the door's model port and nothing else: not another user's
  container, not the internet, not the model server directly, not the agent manager, not the
  machine it runs on. Both sides of the door need a key: the website and the manager show the
  door's own, and each container shows a token made for it alone. Like the containers' keys,
  both are derived from `HERMES_AGENT_KEY_SECRET`, so there is nothing more to set.
- Containers are **started when needed and stopped when idle**: the first question of a user
  starts theirs (about two seconds on a test machine), and one that nobody has asked anything
  for `AGENT_IDLE_MS` (ten minutes) is stopped. At most `AGENT_MAX_RUNNING` (three) run at
  the same time; when another is needed, the one that has been idle the longest is stopped,
  unless every one of them was asked something in the last 30 seconds, in which case the
  newcomer gets the outage notice. Storage stays when a container stops.
- The website asks the manager before every question (that is what starts the container), and
  makes the same two checks as before inside the user's container: a name that is no agent
  must get 404, and the agent must report the memory tool and no other. Opening a page never
  starts a container.
- The standing instructions and the agents' settings are part of the agent image and are
  written into every agent each time its container starts. So, unlike with profiles, a change
  to `SOUL.md` or `SOUL.personal.md` reaches existing agents: rebuild the image, and each
  container picks it up the next time it starts.

### Set-up with containers

You need Docker 28 or later on the agent host (older versions cannot keep the machine off a
container's network; the manager checks every network it makes and refuses to use one that is
not private), and the account that runs the agent manager must be able to use it. Rootless Docker under that account is the better choice: whoever can use a root
Docker daemon is root on the machine. The website needs no access to Docker. Neither the
Hermes gateway of the set-up above nor a template profile is needed in this mode.

1. Build the two images, on the agent host, from a checkout of this repository:
   ```
   docker build -f deploy/hermes/container/Dockerfile -t bugfinder-agent:0.19.0 deploy/hermes
   docker build -f deploy/hermes/door/Dockerfile -t bugfinder-door:1 .
   ```
   Build them again after an update that changes `deploy/hermes` or `src/hermes/door*.ts`
   (see [Updating the images](#updating-the-images)).
2. Make a folder for the agents' storage that only the manager's account can enter, on a
   disk with room for `AGENT_STORAGE_CAP_MB` per user, and set it as `AGENT_DATA_DIR`. It must
   be on a filesystem that keeps Unix owners and modes (ext4, xfs and the like, not NTFS or
   exFAT). The manager never makes this folder itself and serves no agent while it is
   missing. So on a drive that can be unplugged, use a folder on the drive and not the place
   the drive is mounted at: when the drive is not there, users get the outage notice instead
   of agents that quietly start again with empty memories.
3. Settings of the agent manager: `AGENT_ISOLATION=containers`, `AGENT_MANAGER_SECRET`,
   `HERMES_AGENT_KEY_SECRET` (at least 32 characters, made for this purpose), `AGENT_DATA_DIR`,
   and the model server as the website has it: `MODEL_BASE_URL`, `MODEL_NAME`,
   `MODEL_CONTEXT_TOKENS` and, if the model server wants one, `MODEL_API_KEY`. The model
   address must be one that other machines can reach: inside the door's container, `localhost`
   is the door itself, and the manager refuses such an address. The other settings and their
   defaults are in the main README.
4. Start the agent manager: `npm run start:agents`. It starts the door, says which limits this
   Docker enforces, and from then on starts and stops the users' containers. With the manager
   secret, `GET /v1/health` answers `{"ok":true,"isolation":"containers","door_image":"sha256:…"}`
   when Docker answers, both images are there and the door is up and made from the image there
   is now; when it is not ok, the manager's log says why. `door_image` is the image the running door was made from (null when
   Docker did not say).
5. On the website set `AGENT_ISOLATION=containers`, `HERMES_BASE_URL` to the door
   (`http://127.0.0.1:8643` on the same machine), `HERMES_AGENT_KEY_SECRET` to the same value
   as on the manager, and remove `HERMES_API_KEY`. `AGENT_MANAGER_URL` and
   `AGENT_MANAGER_SECRET` stay as they are. Restart it.

A website and a manager that disagree about `AGENT_ISOLATION` do not half work: the manager
answers 409 to requests meant for the other way, and users get the outage notice.

### Updating the images

Build them under the same names as in step 1, then restart the agent manager. At its start, and
whenever its health is asked, it compares the image the running door was made from with what the
name stands for now. When they differ it replaces the door as soon as nobody has waited for an
answer for ten seconds, which stops the users' containers once; each comes back with its user's
next question. Until then the health answer is not ok, and the log says that the door is an older
one. `door_image` is afterwards what `docker image inspect --format '{{.Id}}' bugfinder-door:1`
prints. An image that could not be looked up is compared as soon as Docker answers. A user's
container that runs on the older agent image is left to finish, and gets the new one with its
next start.

A door that has to be started again for changed settings also waits until nobody is being answered.
The manager answers no question meanwhile, and its log says what it waits for. It cannot tell
when the secret is what changed: then an answer in progress ends.

### Backups

Back up all of `AGENT_DATA_DIR` with its owners, `install-id` among it. When a folder is put back
without that file, the manager finds the id again by the users' volumes or by the folder's path
on the things it made in Docker.

Where neither is there (the volumes were removed, and the door is of a version that did not note
the path), nothing shows that the folder and what Docker has belong together. A door that was
started with this install's settings and secret does not show it either: the folder can be another
install's backup, and once it is taken, this install works with the files in it. So the manager
does not start and changes nothing. Its log names the id that Docker has, and says what the door
tells and how many users the folder has files of. Look at the folder. When you are sure that it is
that install's storage, confirm it and start the manager once more:

```sh
echo <id> > AGENT_DATA_DIR/install-id.confirm
```

The manager notes the confirmation, with the time and what was known, in
`AGENT_DATA_DIR/install-id.log` before it changes anything. When it cannot be sure that the note
is on the disk, it says so and does not go on: a crash could leave the storage taken over and no
record of who confirmed that. Start it again once the disk works. Then it writes `install-id` again and
removes the confirmation: it counts once, and only for the id that Docker has.

### Moving the storage

The manager keeps an id of its own in `AGENT_DATA_DIR/install-id` and puts it on what it makes
in Docker (label `bugfinder.install`), so that it knows its own things again.

1. Stop the agent manager, and the users' containers:
   `docker rm --force $(docker ps -aq --filter label=bugfinder.instance=bugfinder)`.
2. Copy **all** of the old folder, as root and keeping the owners: `cp -a /old/agents /new/agents`.
3. Set `AGENT_DATA_DIR` to the new folder and start the manager. Each user's volume is made anew
   on the new folder with their next question. Remove the old folder when you are satisfied.

A container that was left running on the old folder is stopped when the manager starts, so that
nothing more is written there. The same goes for one whose folder was exchanged under the same
path (a link that leads elsewhere now, another drive, a copy put in its place): the manager
compares the folder itself before every question. A user whose folder was not copied, or is gone or
empty, gets the outage notice and not an agent with an empty memory; the log names the folder. If nothing was copied at all, or the
old folder's manager still runs, the manager does not start and changes nothing. To give a user
an empty memory on purpose, remove their volume by hand: `docker volume rm <bfu-name>`.

### Two installs on one Docker

Everything on a Docker daemon shares one set of names. Give every install but one a name with
`AGENT_INSTANCE` (lowercase letters, digits and dashes; the default is `bugfinder`), and its own
`AGENT_DATA_DIR`, `AGENT_DOOR_PORT`, `AGENT_MANAGER_PORT` and secrets. With `AGENT_INSTANCE=staging`
the door is `staging-door`, and a user's container, volume and network are `staging-bfu-…`. With
the default name they are `bugfinder-door` and `bfu-…`, as they always were. Put the prefix before
`<bfu-name>` in the commands on this page, and the name in the place of `bugfinder` in the label.
The networks' interfaces are `bfu…` for every install, so the one firewall rule below covers them all.

A manager that finds another install's id under its name, or only storage that is in other
folders, does not start: it changes nothing, and its log says what to do. What a version without
ids left behind is taken over when it is this install's by its settings or by where its storage is.
The empty volume `bugfinder-install` (`staging-install`) says whose the name is, so that only one
of two installs that start at the same moment gets it. To give a name up for another install,
remove it as well: `docker volume rm bugfinder-install`.

Before you change the name of an install that has run, stop its manager and remove its containers
as in step 1 above. Its storage folder stays as it is: the names in it do not change.

### Moving existing agents into containers

Agents that were created as profiles keep their names, so the website finds them again once
they are in their owner's container. What moves is what they remember (`MEMORY.md` and
`USER.md`); settings and standing instructions are written fresh.

1. Back up the Hermes home and the website's database.
2. Do steps 1 to 3 above, and stop the website, the agent manager and the Hermes gateway.
3. See what would happen, then do it. An agent's name does not say whose it is, so the script
   asks the website's database (opened read-only) for its users and projects:
   ```
   npm run agents:move -- --database /path/to/the/site/data/app.db
   npm run agents:move -- --database /path/to/the/site/data/app.db --apply
   ```
   It prints names and counts, never what an agent remembers. Memory an agent already has in
   its container is never written over, so running it twice does no harm. Homes whose user or
   project no longer exists are listed and left alone. The move is done when the command ends
   with status 0: every agent then has all of its memory in its container, brought now or by an
   earlier run. Otherwise it says for each agent which of these it is:
   - *only a part of its memory* arrived, because writing the rest failed: run the command
     again, and it brings what is missing;
   - the agent *has other memory* in its container, or its old home changed after it was moved:
     nothing was written, and you decide by hand what to keep;
   - *it cannot be told* whether a memory file that is empty now had arrived: nothing was written.
     An earlier version of the script left no reliable note of that. If the agent dropped it
     itself, empty the same file in the old home (keep a copy) and run the command again; if it
     never arrived, run it again with `--fill-empty` after `--apply`;
   - the agent image *cannot tell* whether the memory there is all of it: it was built before
     this check existed. Build it again (step 1) and run the command again.
4. Start the agent manager and the website with the settings above.

The script never changes or removes the old homes. To go back, set `AGENT_ISOLATION=profiles`
and the earlier `HERMES_BASE_URL` and key again on both sides and start the gateway: the
agents are as they were at the move (what they learned in containers since then stays in the
containers' storage). Remove the old homes only when you are sure you will not go back.

### What to know about containers

- **Tested where.** The whole path was run with real Docker and a real Hermes Agent 0.19.0,
  with a stand-in model server (`tests/hermes/real-containers.test.ts`; build the two images
  and run it with `REAL_AGENT_IMAGE=bugfinder-agent:0.19.0 REAL_DOOR_IMAGE=bugfinder-door:1`).
  That test looks out from inside a user's container and finds no way to another user's
  container, the internet, the machine or the model server except through the door, floods
  the door with connections, and restarts and removes the door under the manager. A second
  reviewer then attacked the set-up from inside a container; what that found is fixed and is
  part of the test now. All of it ran against a root Docker daemon. **It has not been run
  under rootless Docker or with a real model yet.**
- **Assume a container can be taken over.** The design goal is that an agent which is fully
  under someone else's control (through text hidden in a repository, or a fault in Hermes)
  reaches nothing but its own user's storage and the model. It does not make that user's
  agent trustworthy again. At every start the settings files are written anew, Python loads
  no packages from the storage, and the two folders Hermes runs code from (`hooks`,
  `plugins`) are emptied; but the rest of Hermes's home is the user's own and stays, and
  Hermes may read more from it than we looked at. To reset one user's agents, remove their
  storage (see the end of this list).
- **One-way packets to the machine.** A container cannot open a connection to the machine it
  runs on, and gets no answer from it. With a root Docker daemon it can still send single UDP
  packets, blind, to services of the machine that listen on all addresses. Every user
  network's interface is named `bfu` plus twelve characters, so one firewall rule closes
  this: `iptables -I INPUT -i 'bfu+' -j DROP` (or the same in nftables), kept across restarts
  the way your system keeps firewall rules. We ran that rule and it stopped the packets. With
  rootless Docker the packets should end in Docker's own network namespace and not at the
  machine; that has not been run.
- **Other accounts on the agent host.** The door and the manager listen on the loopback
  address, where every local account can connect. They get nothing without the keys, but an
  account that takes the door's port while the door is down would be sent the website's
  requests. Use the agent host for this only, as for the set-up with profiles.
- **What a container may ask the model server.** Anything under `MODEL_BASE_URL`, with the
  operator's key, as often as it likes: the door limits connections, not requests or tokens.
  That fits a model server of your own. With a paid provider, or one that stores things per
  key, one user's agent could run up cost or read what another's stored there.
- **One user cannot hold up the others for long.** A container that hangs while it starts or
  while an agent is set up in it keeps its own user waiting, not the rest. Starting and
  stopping containers is still done one at a time. If the door is lost, the manager starts
  it again with the next question, which stops every running container once.
- **One manager per storage folder.** The manager, and `npm run agents:move -- --apply`, hold
  the lock file `manager.lock` in `AGENT_DATA_DIR` while they run (the empty `manager.lock.guard`
  beside it belongs to it and stays). A second one started on the
  same folder says who holds it and stops before it asks Docker anything; one whose port is
  taken stops at the same point. A lock left by a crash is taken over by itself. A manager that
  finds the folder taken over changes nothing more in Docker. A manager from before the lock is
  not noticed on another port: stop it first, or both start and stop the same containers. While a
  manager starts it answers already: `GET /v1/health` says `"ok":false` and everything else
  gets 503, until it knows what Docker runs and the door is up.
- **All containers run as the same unprivileged user id.** They are kept apart by Docker, not
  by that id: a way out of a container that gives its user id on the machine would reach
  every user's storage. Rootless Docker maps that id to one of the account's subordinate ids,
  which is one more reason to use it.
- **Limits under rootless Docker.** Memory, CPU and process limits need cgroup v2 with the
  controllers delegated to the account (see "Limiting resources" in Docker's rootless
  documentation). The manager checks at start and logs a warning naming the limits this
  Docker does not enforce. The containers keep users apart either way; without the limits one
  user's agent could use more than its share of the machine.
- **The storage cap is a check, not a quota.** A container's storage is measured each time
  the container starts. A user over `AGENT_STORAGE_CAP_MB` gets the outage notice and the
  manager logs which container it is; nothing of theirs is deleted. Between two starts a
  container could grow past the cap. An agent has only its memory tool, which Hermes keeps
  small, so what grows is mostly Hermes's own logs and session store. For a hard limit, put
  `AGENT_DATA_DIR` on a filesystem with quotas.
- **The manager's account controls the containers.** Whoever can run `docker` as that account
  can enter every user's container. Keep the account for this purpose only. The files under
  `AGENT_DATA_DIR/homes` belong to the containers' own user (with rootless Docker, a
  subordinate id of the account), so back them up with `docker run` and a volume, or as root.
- **One secret, many keys.** Every container's key and the door's own key are derived from
  `HERMES_AGENT_KEY_SECRET`. To change it, set the new value on both sides and restart the
  manager and the website: the manager sees that the door was started with other settings,
  replaces it and stops every container, and each container gets its new key with its next
  start. A container's key is in that container's own storage (Hermes reads it from its
  `.env`), written again at every start: an agent that could read it would hold the key to
  its own container, which nothing but the door can reach.
- **The door is the one place that sees everything.** It holds the model key and passes every
  prompt and answer. It keeps nothing but the time each container was last asked something,
  and it runs with the same restrictions as the agent containers. Its port for the website is
  published on the loopback address only; if the website runs on another machine, put a
  private network or a TLS proxy between them, as for the manager.
- **After a restart of the machine.** The door is restarted by Docker; the users' containers
  are not, and the manager clears what is left of them when it starts. Each comes back with
  its user's next question.
- **What stays as described above.** One question at a time per agent, the deletion of each
  run's session, the outage notice, logs, injected text and the blind spots of the tool check
  are the same in both set-ups. What a compromised or misled agent can reach is what changed:
  its own user's storage and the model, and nothing of anyone else's.
- **Removing a user's agents.** Nothing removes a user's storage when the user goes away.
  While the manager is stopped: `docker volume rm <bfu-name>`, then delete
  `AGENT_DATA_DIR/homes/<bfu-name>` and `AGENT_DATA_DIR/index/<bfu-name>.json`.

## The read for the stats page

The website's Stats page shows each user the memory of their own agents and how much storage
they hold. The agent manager answers both with one read, and that is all the two routes do:

- `GET /v1/stats?agent=<name>&agent=<name>…` with agents as profiles: the size of the homes
  named and their two memory files. There is no storage limit in this mode.
- `GET /v1/users/<user>/stats?agent=<name>…` with one container per user: the size of the
  user's whole storage against `AGENT_STORAGE_CAP_MB`, and the memory files of the agents named.

Both need the manager's secret, take up to 32 agent names of the usual shapes, and answer 409
when asked the way this manager does not keep its agents. The website derives every name from
the signed-in user; no text from a browser reaches a command. With agents as profiles and more
projects than one read takes, it asks several times and adds the sizes up. When one of these
reads fails, the sum is shown as "at least" so much.

With containers, the manager's account cannot read a user's files, so the read runs
`read_stats.py` from the agent image: inside the user's container when it is running, and
otherwise in a short-lived container of its own that has the user's storage read-only, no
network, no keys and a read-only file system. A page load never starts a user's container and
does not count as use, so it keeps none running. The script opens every path step by step
without following links and reads at most 8 KB of each memory file.

A read has 10 seconds, waiting included, which is less than the website waits for it. The
short-lived containers run one at a time, and a question never waits for them. Whoever asks for
the same while a read waits or runs gets that read's answer. One whose page is gone or whose
time is nearly up is dropped before it starts anything, and more than 16 at a time are refused.
With agents as profiles the manager adds up the homes itself: in between its other work, and
only for as long as a page waits.

The size and the memory are read apart, and one can be missing while the other is shown. A size
that is not known to be all of it (a folder that could not be read, for example) travels under a
name of its own and is shown as "at least", without the bar against the limit; the manager logs
why. A memory file that is there and cannot be read makes the memory unavailable, not empty.
A user is shown as having nothing yet only when Docker says that there is no such volume and
there is no folder either. When Docker does not answer, or when the volume and the folder do not
fit together (right after `AGENT_DATA_DIR` was moved, until the user's next question), the two
cards say that they cannot be shown.

**Build the agent image again** after updating. An image from before the Stats page has no
`read_stats.py`, and the two cards then say that the agent host is not answering (the manager
logs the failed read). One from before the size was checked for completeness does not say when
part of it is missing, so the storage card says "at least" until the image is built again and
the user's container has started from it. Nothing else stops working with an older image.

Tested with a fake Docker throughout, and the read of a stopped container against a real
Docker with a stand-in image that holds the script (`tests/hermes/real-stats-read.test.ts`,
run it with `REAL_AGENT_IMAGE`). **Not yet run with the real agent image or under rootless
Docker.**

## What to know before relying on it

- **The gateway key is access to Hermes on that host.** In Hermes 0.19.0 one key covers every
  agent's route, the default home's route and the gateway's scheduled-job routes. The
  `platform_toolsets` lines keep the chat routes down to the memory tool, but treat the key
  as the ability to act as the Hermes account: only the website may know it, and the Hermes
  account should own nothing but its Hermes home. Without the `platform_toolsets` block the
  default home offers a terminal, file and browser tools to anyone holding the key.
- **Both services speak plain HTTP.** The gateway and the agent manager listen on the
  loopback address by default. If the website runs on another machine, put them behind a
  private network or a TLS proxy; the key and the manager secret travel in request headers.
- **Multiplexing must stay on.** With `multiplex_profiles` off, Hermes ignores the agent name
  in the address and every question would reach the default home and share one memory. The
  website checks for this before every question and shows the outage notice instead.
- **The agent homes hold user data.** Each home keeps the notes its agent saved to memory.
  Sessions are deleted after each question (also when the gateway has lost track of a run).
  The website checks the answer to that delete and tries it three times; if the gateway still
  does not confirm it, the session, with the records that were sent, stays in that home's
  `state.db`, and the website's log says so with a warning that names only the agent and the
  session: `hermes: agent <name>: session <id> could not be confirmed deleted (...)`. Look for
  that line, and remove such a session once the gateway is back, for example with
  `curl -X DELETE -H "Authorization: Bearer <key>" http://127.0.0.1:8642/p/<name>/api/sessions/<id>`
  (the key the website uses for that agent). After that warning nothing retries it on its own.
  Protect and back up the Hermes home like the website's database. Nothing
  removes an agent's home when its project or its user goes away; remove it by hand with
  `hermes profile delete <name>` while the gateway is stopped.
- **A personal agent's memory spans projects.** What a user tells it about one project can come
  up when they ask about another. It is still that one user's memory only.
- **Changing the template does not change existing agents.** Each agent's settings and standing
  instructions are written when it is created. This holds for both kinds: a later edit of
  `SOUL.personal.md` reaches new personal agents only.
- **The tool check has blind spots.** The website asks Hermes which tools an agent has and
  refuses the agent if anything but memory is reported. Hermes 0.19.0 does not report
  everything there: MCP servers added with an `mcp_servers` section, and a few built-in
  toolsets, do not show up. The shipped template gives memory only and turns MCP servers off
  (`no_mcp`); keep it that way, because the check will not catch every change to it.
- **One writer, with exceptions.** The one-at-a-time rule is kept by the website process, and a
  lock next to the database lets only one website run on it (one of a version from before the
  lock does not take it). When the website stops, it stops the run in progress;
  if it was killed, or the agent host did not confirm the stop within 15 seconds, the next start
  stops that run and deletes its session before the same agent is asked anything else. It leaves
  the run of another website that still uses the database alone. A run whose acknowledgement never
  reached the website is looked for among the agent's stored sessions (those whose id begins with
  `run_`, or that Hermes knows as a run), so do not start runs of your own on these agents. With
  many stored, that takes several tries, and each goes on where the last one stopped. While a
  run cannot be confirmed over, questions to its agent are answered from the records as "busy" and
  the log says why. That ends at the latest `MODEL_TIMEOUT_MS` plus two minutes after the run
  began: if it is still going then, against all limits, it could save a memory note while the
  next question is answered.
- **Logs.** Hermes writes the first 80 characters of every prompt to `logs/agent.log` in the
  agent's home and in the default home. With the project assistant's prompts that is a fixed
  heading and the start of the repository's name. For a personal agent, expect the start of
  its prompt there too.
- **Outages.** A model that refuses or is unreachable shows up as a failed run once
  Hermes has finished retrying. A model that never answers is given up on after
  `MODEL_TIMEOUT_MS` (10 minutes by default); the run is then stopped and the user gets the
  outage notice. An answer of "no reply" from Hermes is treated as an outage too.
- **Long prompts and load.** A question is refused (as an outage) if it would exceed Hermes's
  10 MB request limit or the context window. Set `context_length` in the template to the
  model's real window, or Hermes will assume a smaller one. Hermes runs at most 10 questions
  at once across all agents by default (`gateway.api_server.max_concurrent_runs`); beyond
  that users get the outage notice.
- **Outbound connections.** On start-up and first use, Hermes 0.19.0 tried to fetch model
  metadata from `openrouter.ai` and downloaded a helper binary (`tirith`) into its home.
  Hermes also has auxiliary model settings (for summaries and the like) that we did not
  examine and that may default to a hosted provider. If nothing may leave the machine, block
  outbound traffic for the Hermes account except to the model server. We did not look for
  settings that turn these off.
- **API keys per agent.** Newer Hermes documentation describes one key per agent instead of
  one for the gateway; for that, set `HERMES_AGENT_KEY_SECRET` (the same value on the website
  and the agent manager) and leave `HERMES_API_KEY` empty. That mode is covered by unit tests
  only and has not been run against a Hermes version that works this way.
  To rotate the secret: stop the website; set the new `HERMES_AGENT_KEY_SECRET` for the agent
  manager and the website; restart the agent manager, which writes each existing agent's new
  key into that agent's `.env` (its memory is left alone) and logs
  `agent key settings checked in N agent home(s), M brought up to date`; then restart the
  gateway (`hermes gateway run`) so it reads the new keys, and start the website. The manager
  also brings an agent's key up to date whenever the website first asks for that agent after
  a restart. To confirm the gateway picked the keys up, ask the assistant of a project that
  already has an agent something: the page then says "Your own agent for this project is
  available" only when the gateway accepted that agent's new key; "not ready" means it did not
  (restart the gateway). Switching back to one shared key works the same way and removes the per-agent
  keys.
- **Who can tell that an agent exists.** Hermes answers 404 for an unknown agent before it
  checks the key, so anyone who can reach the gateway can test whether a given name exists.
  Names are 96 random-looking bits derived from internal ids, and the gateway should not be
  reachable by anyone but the website.
- **Injected text.** Repository content reaches the agent inside the records, marked as data.
  A model that follows instructions hidden there could save a misleading note to its memory.
  For a project agent the damage is limited to that one user's agent for that one project. A
  personal agent reads the records of all its user's projects, so text hidden in one project
  could affect its answers about the others, but not another user's agent. The records outrank
  memory in the standing instructions of both kinds, and the website checks every cited id,
  but the risk is not zero.
