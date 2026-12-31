# Architecture and conventions

This is the map every contributor (human or agent) works from. The interfaces it refers to
are in `src/core/ports.ts`, `src/core/types.ts`, `src/lab/contract.ts` and `src/lab/ports.ts`.
Those four files, `src/checks/catalog.ts`, `src/config.ts` and `fixtures/manifest.ts` are the
shared foundation: modules are built against them and do not change them.

## What the product does

A developer signs in, picks a repository and a commit, and starts a review made of
operator-approved checks. The site shows the exact commit, which checks ran, what each one
expected and observed, sanitized evidence and a suggested fix. The developer then picks the
corrected commit, reruns the same checks, and sees both runs side by side. A finding is
marked fixed only when the same check passes on a newer commit. An assistant answers
questions about the project's history from the stored records. A separate section, the
personal agent, answers questions about all of the user's projects together.

## Parts

| Part | Directory | Role |
|---|---|---|
| Store | `src/db/` | SQLite. Every record, every owner-scoped query. Implements `Store`. |
| Sign-in | `src/auth/` | Sessions, CSRF, GitHub sign-in, fixture sign-in. Implements `AuthService`. |
| GitHub | `src/github/` | Read-only: repositories, commits, snapshots, access rechecks. Implements `GitHubProvider`. |
| Lab engine | `src/lab/` (engine, job store, adapters, worker server) | Job states, duplicates, restart recovery, HTTP binding of the contract. Implements `LabEngine` and `LabAdapter`. |
| Lab checks | `src/lab/checks/`, `src/lab/executors/`, `src/lab/traffic.ts`, `lab-probe/`, `fixtures/repos/` | The checks themselves and the two ways to run them (fixture, Docker), plus the traffic models that write input for the input-logging check. Implements `JobExecutor`. |
| Reviews | `src/reviews/` | Say before a review which checks can run, start a review, sync results, finding lifecycle, run comparison. Implements `ReviewService`. |
| Assistant | `src/assistant/`, `src/model/` | Record-based summaries, local model client, citations, notes. Implements `AssistantService`, `ModelClient`, `SourceReviewer`. |
| Personal agent section | `src/personal-agent/` | One conversation per user about all of their projects, answered by the user's personal agent or from the records. Implements `PersonalAgentService`. |
| Hermes agents | `src/hermes/`, `deploy/hermes/` | Optional. One project agent per user and project, behind the per-project assistant, and one personal agent per user: naming, the gateway client, and the agent manager that creates homes. Implements `AgentDirectory`. |
| Web | `src/web/`, `public/` | Fastify pages and JSON API. No business rules of its own. |
| Composition | `src/compose.ts`, `src/startup.ts`, `src/server.ts` | Wires real implementations together from `AppConfig`, and starts and stops the site. |

## Two modes

- **fixture**: built-in users and demo repositories (`fixtures/manifest.ts`), the lab engine
  runs in process with the fixture executor, and there is no model except the optional
  traffic models of the input-logging check (`TRAFFIC_MODELS`). It uses the same job
  contract and the same record types as live mode. Every page says "fixture", and fixture
  records are stored with `mode = "fixture"` in a separate database file.
- **live**: GitHub App sign-in, a separate lab worker process reached over HTTP, and an
  optional local model. Nothing falls back from live to fixture.

## Rules that are never relaxed

1. **Ownership is checked on the server for every record.** A record that belongs to
   someone else behaves exactly like one that does not exist (`null` from the store, 404
   from the web layer).
2. **No fake success.** Only an assertion can pass or fail. Source checks flag or do not
   flag. `skipped`, `unsupported`, `error` and a failed job are shown as such and never
   counted as a pass. A missing check is not a fix.
3. **A finding is `verified_fixed` only** when one run of the same check reported the item
   satisfied (a pass that did not report it says nothing about it, and neither does a result whose
   evidence does not show that the item was looked at, see `whyUnproven`) on a commit that descends, as confirmed by GitHub, from every commit
   where the problem was observed. A run on one of those commits, or on a commit whose
   relation to any of them is unknown, resolves nothing. The status is projected from all
   stored results, so it does not depend on the order runs finish in; when several runs
   qualify, the earliest one is the resolving run. A source suspicion is `no_longer_flagged`
   under the same rule, and only when that review's coverage shows that the flagged file was
   read. The model source review needs more, because a model leaves out on one run what it named on
   another: the website sends the findings it knows with the job (`earlier_findings`), the lab looks
   for their lines in the source and asks the model about those that are still there, and the finding
   closes only when its line is gone or the model pointed to code, found in the source, that takes
   care of it (`earlier` in the coverage). A finding that was flagged on more than one line, because
   it was moved or is another line on another branch, is asked about with all of them
   (`other_lines`), and an answer closes only what was seen on the lines it was asked about. The lines
   of several findings can read the same, and nothing else tells them apart when one was moved: a line
   in a new place, or where another finding was once, counts for each of them that may be there. A line is recognized by a fingerprint that is
   made with `LAB_SHARED_SECRET` and the project: a plain hash would confirm a guessed secret, and for
   the same reason no page, export or API answer shows it (`shownEvidence`). Findings from before
   there were fingerprints, or from before that secret was changed, go by their stored excerpt, and
   count as still there when it cannot tell. A report about a line with a known finding is that
   finding again when the model says so, or uses the same title, or cannot mean another one. A review that does not mention the file closes nothing before GitHub has said that the
   archive it read held the file: opening a page never asks GitHub, so it never closes such a
   finding either. A comparison never calls a pair "Verified fixed" while the finding itself is open.
   This holds for every stored finding: `FINDING_RULE` in `src/reviews/ledger.ts` is the version of
   the rule, and `settled_findings` in the database says under which one a project's findings were
   last brought in line. The site does that at its start for every project that is not up to date,
   and withdraws a resolution that nothing on record supports. Raise the version with the rule.
   What the owner says of a finding ("Not a problem", `src/reviews/dismissal.ts`) is no evidence, so
   it is stored apart (`finding_dismissals`) and never changes a status. Whatever counts or lists
   open findings leaves the marked ones out and says so. So nothing may come under a mark that was not
   meant by it: a committed secret gets the key of a marked finding only when it is known to be that one
   (`src/reviews/secret-identity.ts`), and no result closes a finding whose secret may be reported
   under another one's mark (`doubtAboutSecret` in `src/reviews/ledger.ts`).
4. **Secrets stay on the trusted server.** GitHub tokens are encrypted at rest and never
   reach the browser, the lab, a model prompt or a log line. What the lab itself puts in
   evidence never holds the values of cookies it received or its synthetic password. Of a line
   of app output only words of a fixed list, error codes and places in the app's files are kept.
   Source lines kept as evidence are redacted before they are stored, by patterns: a secret in a
   shape no pattern knows can still get through (see "Security" in the README).
5. **The lab decides nothing from user input** beyond the commit and the list of approved
   check ids. No request carries a command, a path, a mount, a network or a URL to probe.
   Nothing of a repository or of its packages runs outside the app container, so the lab never runs
   npm: `src/lab/dependencies.ts` reads the lock file as data and downloads only from the npm
   registry, only files that have the hash given there.
   The input-logging check takes its routes from `bugfinder.json` inside the snapshot, accepts
   only same-origin paths, and posts them only to the app container on the internal network. The
   file also declares what the app answers when it takes an entry; without that answer a field is
   never called satisfied. The probe compares the answers and reports a yes or no and a status,
   never a text of a page. Of the address a redirect led to it reports only what kind it is (the form
   again, the form with another query, another page of the app, or another host) and whether it is what
   `bugfinder.json` declares: no part of the address leaves the container.
6. **Text from repositories and from models is data.** It is never treated as instructions,
   and it is always escaped when rendered. Traffic models only write the values that are
   submitted; whether a check passes is decided by the lab from markers it adds itself.
7. **No cloud inference.** If the local model is unavailable, the chat says so and reports
   stay readable.
8. **Assistant memory is scoped by user and project**, both, on every read and write. The
   personal agent's memory and conversation are scoped by user, and it is given the records of
   that user's projects only.

## The personal agent section

`GET /agent` shows the page and `POST /agent/chats/<chat id or "new">/ask` takes a question. It
sits beside the per-project assistant (`/projects/:projectId/assistant`) and does not change it.

- **Its own agent.** Each user has one personal agent, separate from all of their project
  agents, with its own home and memory. `AgentDirectory.personalClientFor` returns its client.
- **What it is given.** Every question goes out with the records of every project the user owns
  in the site's current mode, inside the agent's context budget. Citations are checked as the
  assistant checks them, and the page links only ids that passed.
- **What is not checked.** The site checks that every cited record is the user's own, and checks
  stated results against the cited records. It cannot reliably read which project a sentence is
  about, so repository names never support or contradict a statement; they only add doubt
  (`src/personal-agent/claims.ts`): a statement that names a project, or follows the mention of
  one, and rests on another project's record is kept with the "not checked" note. So is
  every reply that cites a record and holds a sentence not positively checked
  (`src/assistant/verified.ts`). What a stored result shows is decided in one place,
  `src/assistant/shown.ts`, by the ledger's rule for evidence: a pass that is not evidence is
  "unconfirmed" in the site's own answers, in the records sent to a model and in this check. To
  make the binding visible either way, each link names its record's project, looked up in the
  user's stored records when the page is rendered.
- **Storage.** Messages are stored per user in `personal_agent_messages`, each in one chat.
- **Chats.** Table `chats` holds the chats of both places: a personal chat has no project, an
  assistant chat has one. Every message row names its chat, and deleting a chat deletes its
  messages. A question names its chat or asks for a new one (`src/chats/index.ts`); a chat is
  created with its first question, never before.
  Only the exchanges of that chat go into the prompt. A chat with a question that has no answer
  yet cannot be deleted. `src/chats/exchanges.ts` groups messages into exchanges, a question with
  its own answers by turn id, before anything is cut: the page shows 50 exchanges at a time with
  links to the ones before and after (`?at=<message>`), and a pair of which it is not certain that
  it is one never goes into the prompt. `src/chats/reader.ts` reads a chat for that a part at a
  time, from the message that is asked for, and the texts only of what is shown or sent. So a page
  and a question take as long in a chat of thousands of questions as in a short one.
  The migration that added the table put each existing conversation into one chat titled "Earlier
  conversation". Table `earlier_chats` says which chat that is, since a title can be edited:
  `POST /agent/ask` and `POST /projects/:projectId/assistant/ask`, which only pages from before
  chats send to, put their question there. With no earlier conversation they
  start a chat; when the earlier chat was deleted, or may have been, they store nothing and
  answer with the typed question and the chats to choose from.
  A site of the version before chats, still running after a newer one upgraded the database,
  stores its messages without a chat. Two triggers in the database put each of them, as it is
  stored, into the chat of the question with the same turn id, or else into the earlier
  conversation, which is made when there never was one. When it was deleted, or may have been,
  they go into a chat of their own (`late_chat_id`), which never takes the deleted one's place for
  the two addresses above. The migration that added the triggers did the same for messages left
  without a chat by an upgrade before it.
- **No agent.** In fixture mode, and in live mode without an agent host, answers come straight
  from the records and the page says so. There is no fallback to the bare model, because the
  section is about the person's own agent.
- **The line.** `submit` stores a question and returns; the answer is stored when it is ready,
  and `waiting` tells the page which questions have none yet and how many are ahead of each.
  One user's questions run one after the other in the service, so each prompt is built after
  the answer before it. The agent directory (`src/hermes/agents.ts`) lets one question run at a
  time on the whole site, for every kind of agent, since they share one model; each agent's own
  line (`src/hermes/line.ts`) still keeps a single writer per home. The lines live in the
  website's memory and are bounded: by how many questions one agent, one user and the whole site
  may have in them, and by how long a question waits from when it was asked (`MODEL_TIMEOUT_MS`).
  A question over a bound is answered from the records with the reason. The prompt is built only
  once the question's turn has come.
- **Stopping and starting.** When the site stops, it takes no more questions, answers the
  unanswered ones from the records with the reason, and stops the run on the agent host before
  the database closes (`stopAnswering` in `src/compose.ts`, at most 15 seconds). A run is recorded
  in `agent_runs` from before it is started until it is over and its session is deleted. Rows
  whose process is gone are runs left behind: they are stopped and their sessions deleted before
  their agent is asked anything else. A row names the process that recorded it. For one that does
  not (from before that was recorded), the process counts as gone once nobody else has the
  database open. Only the one website that holds the lock next to the database and has its port
  does this (`src/startup.ts`); the same goes for the interrupted jobs of the in-process lab. No
  question is ever asked again by the site itself.
- **No reply.** When the agent cannot be reached or set up, does not pass the checks made
  before a question, or its run fails, times out or ends without an answer, the user gets an
  outage notice followed by an answer from the records.
- **A reply that is not shown.** A reply that is empty, cut off, or contradicted by the records
  it cited is not shown, and a question too large for the agent's context window is not sent.
  There is no outage notice then: the answer comes from the records and begins with the reason.
- **State.** Unit tested with stand-ins. On a live install the first questions were answered by a real Hermes agent and model; nothing more systematic has been run.

## Coding conventions

- Node 22.18 or newer runs the TypeScript sources directly (type stripping). There is no
  build step. So: **erasable syntax only** (no `enum`, no `namespace`, no constructor
  parameter properties), `import type` for types, and **relative imports end in `.ts`**.
- ES modules. Strict TypeScript, `noUncheckedIndexedAccess`. `npm run typecheck` must pass.
- Runtime dependencies are limited to what `package.json` already lists (fastify and three
  fastify plugins, better-sqlite3, zod, tar). Use the Node standard library for the rest
  (`fetch`, `node:crypto`, `node:test` is not used; tests run on vitest).
- Tests live in `tests/<module>/*.test.ts` and run with `npm test`. They must not need the
  network, Docker, GitHub or a model: inject fakes through the ports. Use
  `fixedClock()` from `src/core/clock.ts` and temporary directories from `node:os`.
- Time comes from an injected `Clock`; ids come from `newId()` in `src/core/ids.ts`.
- Errors that cross a module boundary are the classes in `src/core/errors.ts`.
- Log with the logger you are given (or not at all). Never log tokens, cookies, request
  bodies or repository contents.
- Keep comments to what the code cannot say. No giveaway or placeholder comments.
- This repository is public: no machine addresses, host names, account names, real tokens
  or keys anywhere, including tests and fixtures. Use `example.com`-style placeholders.
