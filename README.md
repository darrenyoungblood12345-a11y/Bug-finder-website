# Bug Finder website

Bug Finder runs a small set of approved security checks against one commit of a GitHub
repository and answers three questions: what was checked, what evidence was found, and did a
later commit really fix it.

It never reports more than it observed. A check that was skipped, is unsupported, or failed to
run is shown as exactly that and never as a pass. A finding is "verified fixed" only after the
same check passes on a commit that is newer than every commit it failed on. A suspicion from
reading source code is labelled as a suspicion and can only become "no longer flagged".

The styling in `public/style.css` is a deliberate placeholder.

## Status

| | |
|---|---|
| Works today, tested here | Fixture mode end to end: sign-in, projects, reviews, findings, comparison, assistant answers from records, JSON API. 562 automated tests. The demo path below was also clicked through in headless Chrome. |
| Built and unit tested, not yet run for real | Live mode: GitHub App sign-in and snapshots (tested against a fake GitHub), the HTTP lab worker (tested over real local HTTP), the Docker executor (tested with a fake `docker` command; no Docker daemon was available), the local model client and model source review (tested against a local fake server). |
| Built, and run against a real Hermes with a stand-in model | Personal agents: one Hermes agent per user and project, each with its own home and memory. Twelve more tests drive a real Hermes Agent 0.19.0 gateway (run them with `REAL_HERMES_BIN`). Not yet run against a real model. See [deploy/hermes](deploy/hermes/README.md). |
| Not built | Deployment scripts, a reverse proxy or TLS setup, clean-up of old snapshots, any check beyond the three listed below. |

## Requirements

- Node.js 22.18 or newer in the 22 line (developed on 22.23). The code is TypeScript that Node
  runs directly; there is no build step.
- A C++ toolchain is only needed if `better-sqlite3` has no prebuilt binary for your platform.
- Live mode only: a GitHub App, Docker on the lab machine, and optionally an OpenAI-compatible
  model server on your own hardware.

## Quick start (fixture mode)

```sh
npm ci
npm start            # http://127.0.0.1:3000, fixture mode, no configuration needed
```

Fixture mode has two built-in users (Alex and Blake), two demo repositories, an in-process lab
that really starts the demo apps as local processes, and no model. Every page carries a
"Fixture mode" banner, and fixture records are kept in their own database file.

```sh
npm test             # 562 tests, about 8 seconds
npm run typecheck
```

### The demo path and what to expect

1. Sign in as Alex and add `fixture-lab/demo-shop`.
2. Start a review of commit `a1f3c5e` ("Add sign-in with a session cookie") with all checks.
   - Session cookie is HttpOnly: **Failed**. Evidence lists the `sid` cookie with its value redacted.
   - Cookie settings in source: **Flagged (suspicion from source)** at `server.js` line 88.
   - Model source review: **Skipped (did not run)**, because fixture mode has no model.
   - Two findings open: one failed assertion, one source suspicion.
3. Start a review of commit `b2e4d6f` ("Set HttpOnly on the session cookie").
   - Session cookie is HttpOnly: **Passed**. The first finding becomes **Verified fixed**.
   - Cookie settings in source: **Nothing flagged (not proof of absence)**. The second finding
     becomes **No longer flagged**, not "fixed".
4. Compare the two runs from the project page: the change labels are "Verified fixed",
   "No longer flagged" and "Not evaluated (not a pass, not a fix)" for the skipped model review.
5. Start a review of commit `c3d5e7f` ("Load settings from a config file"). The app does not
   start, so the assertion ends as **Error (no verdict)** with the app's last output, and no
   finding changes.
6. Add `fixture-lab/demo-notes` (a Python app) and review it: both runnable checks end as
   **Unsupported (did not run)**.
7. Open the assistant and ask "What changed since my last run?". The answer comes from the
   stored records and cites run and finding ids.
8. Sign out and sign in as Blake. Alex's project, runs and findings answer 404, exactly like
   ids that do not exist.

## How it fits together

```
browser ── website (src/server.ts) ──────────── GitHub (read-only, user-to-server tokens)
              │  SQLite store, sessions, findings, assistant
              │  job contract v1 over HTTP, shared secret
           lab worker (src/lab/worker-main.ts) ── Docker (no network, read-only, limits)
              │
           local model (optional, OpenAI-compatible, your own hardware)
              ▲
           Hermes gateway + agent manager (optional): one agent per user and project
```

- The **website** holds every record and makes every decision about findings. It prepares a
  snapshot of the chosen commit and hands the lab a job.
- The **lab worker** runs only checks from the catalog, against only the snapshot named in the
  job. It takes no URLs, commands or free text from users.
- The **model** is optional. Without it the assistant answers from the records and says so, and
  the model source review reports that it did not run. There is no cloud fallback.
- **Personal agents** are optional. With a Hermes gateway and the agent manager configured,
  each user's assistant for a project is a Hermes agent with its own home and memory. It gets
  the project's records with every question, has no tool but its memory, and can explain a
  result but never decide one. Set-up and limits are in
  [deploy/hermes/README.md](deploy/hermes/README.md).

More detail, including the rules the code is held to, is in
[docs/architecture.md](docs/architecture.md).

## Checks

| Id | Kind | What it does |
|---|---|---|
| `session-cookie-httponly@1` | assertion (runs the app) | Starts the app from the snapshot, signs in with a synthetic account, and checks that every cookie set by the sign-in response carries `HttpOnly`. Cookie values are never stored. |
| `cookie-flags-source@1` | source review (rule based) | Reads JavaScript and TypeScript files and flags places where a cookie appears to be set without `HttpOnly`. |
| `model-source-review@1` | source review (local model) | Asks the local model for concerns, and keeps only those whose file and line match the real source. |

Only an assertion can pass or fail. A source review can only flag or not flag.

Supported stack for the assertion: `node-server-js@1`, a `server.js` at the repository root
with no dependencies to install. Anything else is reported as unsupported.

## Job contract v1 (website ↔ lab)

Defined, with validation, in [`src/lab/contract.ts`](src/lab/contract.ts).

| Request | Answer |
|---|---|
| `GET /v1/health` | `200` health: contract version, worker id, runner, offered checks, queue sizes |
| `POST /v1/jobs` | `202` accepted (new job) or `200` accepted (same `idempotency_key` seen before) |
| `GET /v1/jobs/:job_id` | `200` status, or `404` |

Every request carries `Authorization: Bearer <shared secret>`.

- A job names the repository, the commit, a snapshot id, the mode and the checks. It carries
  no credentials and no user text.
- A job is `queued`, `running`, `complete` or `failed`. A complete job has one result per
  requested check, in request order.
- Outcomes: `pass` or `fail` (assertions only), `flagged` or `nothing_flagged` (source reviews
  only), and `skipped`, `unsupported` or `error` for either kind, always with a reason and no
  observations.
- **Duplicate submission**: the same `idempotency_key` returns the existing job. The same key
  with a different body is refused as `idempotency_conflict`.
- **Worker interruption**: jobs are kept on disk. A job that was running when the worker
  stopped is retried up to `LAB_MAX_ATTEMPTS`, then fails as `worker_interrupted`. The website
  shows such a run as incomplete, with no result for any check.
- The website only uses an answer that matches the run it asked for (commit, key, mode, job,
  snapshot, checks in order, and each result's kind). Anything else fails the run as
  `lab_mismatch` and stores nothing.

## Live mode

1. Create a GitHub App with **Contents: read-only** and **Metadata: read-only**, user-to-server
   tokens that expire, and the callback `<PUBLIC_BASE_URL>/auth/github/callback`. Install it
   only on the repositories you want reviewed.
2. Copy `.env.example` to `.env` on each machine and fill it in. Do not commit it.
3. On the lab machine, pull the runtime image once (`docker pull node:22-slim` or your own
   `LAB_RUNTIME_IMAGE`). The lab never pulls images itself. Then `npm run start:worker`.
4. On the website machine, `APP_MODE=live npm start`. Put a TLS-terminating reverse proxy in
   front and set `PUBLIC_BASE_URL` to the `https://` address, which also makes the cookies
   `Secure` and `__Host-` prefixed.
5. The website writes snapshots to `SNAPSHOT_DIR`; the worker must be able to read the same
   directory.

6. Optional: personal agents. Follow [deploy/hermes/README.md](deploy/hermes/README.md) on the
   agent host, then set the `HERMES_` and `AGENT_MANAGER_` variables on the website.

Node does not read `.env` by itself. Use `node --env-file=.env src/server.ts`, or export the
variables from your service manager.

Notes from a first install on a small Linux machine:

- Use a Node build from nodejs.org. Some distribution packages of Node 22 are built without
  TypeScript support and fail with `ERR_UNKNOWN_FILE_EXTENSION` on `src/server.ts`.
- Rootless Docker works for the lab worker. Run the worker as the account that owns the
  Docker socket and set `DOCKER_HOST` to it.
- Before inviting people, set `ALLOWED_GITHUB_LOGINS` and read [docs/testers.md](docs/testers.md).

### Environment variables

Every value in `.env.example` is a placeholder.

| Variable | Used by | Meaning |
|---|---|---|
| `APP_MODE` | website | `fixture` (default) or `live` |
| `HOST`, `PORT` | website | Listen address. Defaults `127.0.0.1`, `3000` |
| `PUBLIC_BASE_URL` | website | Public origin of the site |
| `DATA_DIR` | both | Database, job records, snapshots. Default `./data` |
| `SNAPSHOT_DIR` | both | Where snapshots are written and read. Default inside `DATA_DIR` |
| `SESSION_SECRET` | website | At least 32 characters. Required in live mode |
| `SESSION_TTL_SECONDS` | website | Session lifetime |
| `TOKEN_ENCRYPTION_KEY` | website | 32 random bytes, base64. Encrypts GitHub tokens at rest. Required in live mode |
| `GITHUB_APP_SLUG`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | website | The GitHub App. Required in live mode |
| `GITHUB_API_BASE_URL`, `GITHUB_WEB_BASE_URL` | website | Only for GitHub Enterprise |
| `ALLOWED_GITHUB_LOGINS` | website | Invite list: comma-separated GitHub user names. When set, only these accounts can sign in, and the sessions of an account that is off the list are refused. Empty means any GitHub account |
| `APPROVED_REPOS` | website | Comma-separated `owner/name` list. Only these can be reviewed. `*` on its own means any repository the GitHub App is installed on and the signed-in account can read; it needs `ALLOWED_GITHUB_LOGINS` to be set |
| `MAX_SNAPSHOT_BYTES` | website | Largest snapshot download accepted |
| `LAB_URL` | website | Base URL of the lab worker. Required in live mode |
| `LAB_SHARED_SECRET` | both | At least 32 characters |
| `LAB_REQUEST_TIMEOUT_MS`, `LAB_POLL_INTERVAL_MS` | website | Talking to the lab |
| `LAB_HOST`, `LAB_PORT`, `LAB_WORKER_ID` | worker | Listen address and name |
| `LAB_JOBS_DIR`, `LAB_WORK_DIR` | worker | Job records and scratch space |
| `LAB_MAX_ATTEMPTS`, `LAB_JOB_TIMEOUT_MS` | worker | Retry and time limits |
| `LAB_DOCKER_BIN`, `LAB_RUNTIME_IMAGE` | worker | Docker command and the image apps run in |
| `LAB_APP_MEMORY`, `LAB_APP_CPUS`, `LAB_APP_PIDS`, `LAB_APP_STARTUP_TIMEOUT_MS` | worker | Limits for the app under test |
| `MODEL_BASE_URL`, `MODEL_API_KEY`, `MODEL_NAME` | both | Optional local model, OpenAI-compatible, ending in `/v1` |
| `MODEL_CONTEXT_TOKENS` | both | Context window to budget prompts against. Default 1,048,576 |
| `MODEL_MAX_OUTPUT_TOKENS` | both | Most tokens one reply may have: a whole number from 256 to 4,000,000, or `unlimited`. Unset means no limit, so a reply ends when the model stops, the context window fills or the request times out. With no limit, prompts leave a quarter of the context window free for the reply, at most 65,536 tokens |
| `MODEL_TIMEOUT_MS` | both | Longest one request to the model may take, and the only limit on it: a reply that is slow to start is waited for until then. Default 600,000 (10 minutes) |
| `HERMES_BASE_URL` | website | Address of the Hermes gateway, without `/v1`. Setting it turns personal agents on (live mode only) |
| `HERMES_API_KEY` | website | The gateway's `API_SERVER_KEY` |
| `HERMES_AGENT_KEY_SECRET` | website, agent manager | Instead of `HERMES_API_KEY`, for Hermes versions with one key per agent. At least 32 characters. Not yet run for real |
| `AGENT_MANAGER_URL` | website | Base URL of the agent manager. Required with `HERMES_BASE_URL` |
| `AGENT_MANAGER_SECRET` | website, agent manager | At least 32 characters |
| `AGENT_MANAGER_TIMEOUT_MS` | website | How long creating an agent may take. Default 150,000 |
| `AGENT_MANAGER_HOST`, `AGENT_MANAGER_PORT` | agent manager | Listen address. Defaults `127.0.0.1`, `3200` |
| `HERMES_BIN`, `HERMES_HOME` | agent manager | The `hermes` command and the Hermes home the gateway runs from |
| `HERMES_TEMPLATE_PROFILE` | agent manager | Profile every agent is copied from. Default `bugfinder-template` |
| `HERMES_CREATE_TIMEOUT_MS` | agent manager | Time limit for creating one agent home |

"Both" means the website and the lab worker.

## Security notes

- Every read and write is scoped to the signed-in user on the server. Another user's project,
  run, finding, evidence or note behaves exactly like one that does not exist.
- GitHub tokens are encrypted at rest, stay on the website's server and are never sent to the
  browser, the lab or the model. A token is never resent after a redirect.
- With `ALLOWED_GITHUB_LOGINS` set, a GitHub account that is not on the list is turned away at
  sign-in and nothing about it is stored.
- State-changing requests need a per-session CSRF token. Sessions are `HttpOnly` cookies.
- The app under test runs in a container with no outside network, a read-only file system,
  dropped capabilities, and memory, CPU and process limits. Repository content and model
  output are treated as data and are escaped wherever they are shown.
- Evidence is redacted before it is stored, and each record says what was removed.
- A personal agent is named by the website from ids it has already authorized, never from
  anything a user sent. The agent manager can only create a home with such a name from the
  operator's template; neither the browser nor an agent can choose a path, a command, a
  template or a tool. Before every question the website checks that the agent host keeps
  agents apart and that Hermes reports no tool but memory for the agent, and it deletes the
  agent's copy of the conversation afterwards. Agent answers go through the same citation
  check as the bare model's. The gateway key gives access to Hermes on the agent host, so it
  belongs on the website's server only.

## Known limits

- The source rule check is a heuristic. It reads one line at a time with a small look-around,
  so it can miss cookies built in unusual ways, and in code written without semicolons a
  nearby statement that mentions `HttpOnly` can suppress a flag. It says so in every result.
- A finding that has been observed on more than about 60 different commits can no longer be
  resolved automatically, because commit relations are only computed for a bounded set.
- Old snapshots are not cleaned up yet.
- Only one application stack is supported by the assertion check.
- Personal agents: agent homes are never cleaned up, a change to the template does not reach
  existing agents, and the whole path has only been run with a stand-in model. More in
  [deploy/hermes/README.md](deploy/hermes/README.md).

## Layout

```
src/core/        shared types, ports and errors
src/db/          SQLite store
src/auth/        sessions, CSRF, sign-in
src/github/      read-only GitHub adapter and token vault
src/lab/         job contract, engine, worker server, checks, executors
src/reviews/     starting reviews, findings lifecycle, comparison
src/assistant/   record-based answers, prompts, citations
src/model/       local model client
src/hermes/      personal agents: naming, Hermes client, agent manager
deploy/hermes/   template and set-up notes for the agent host
src/web/         pages, JSON API
fixtures/        demo repositories and fixture users
lab-probe/       the synthetic sign-in probe that runs next to the app under test
tests/           one directory per part
```
