# Hermes agents

In live mode the website can use [Hermes Agents](https://github.com/NousResearch/hermes-agent)
of two kinds. Each agent is its own Hermes profile, with its own home directory and memory:

- A **project agent** answers in the assistant of one project. Every (user, project) pair has
  its own.
- A **personal agent** answers in the "Personal agent" section, about all of one user's
  projects. Every user has one. It is separate from that user's project agents: neither kind
  sees the other's memory.

This directory holds what the operator needs to set that up. Without it the project assistant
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
- **One writer, with exceptions.** The one-at-a-time rule is kept by the website process, so
  it holds for a single website process. When the website stops, it stops the run in progress;
  if it was killed, or the agent host did not confirm the stop within 15 seconds, the next start
  stops that run and deletes its session before the same agent is asked anything else. The rule
  does not cover a run that Hermes accepted but whose acknowledgement never reached the website,
  or a run that Hermes fails to stop within two minutes. In those cases a run may still
  finish on the agent host, and could save a memory note, while the next question starts.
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
  a restart. To confirm the gateway picked the keys up, open the assistant page of a project
  that already has an agent: it says "Your own agent for this project is available" only when
  the gateway accepted that agent's new key; "not ready" means it did not (restart the
  gateway). Switching back to one shared key works the same way and removes the per-agent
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
