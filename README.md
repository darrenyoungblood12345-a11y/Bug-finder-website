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
| Works today, tested here | Fixture mode end to end: sign-in, projects, reviews, findings, comparison, assistant and personal agent answers from records, separate chats in both, report export, model and token display, JSON API. 3,504 automated tests. The demo path below was also clicked through in headless Chrome. |
| Built and unit tested, not yet run for real | Live mode: GitHub App sign-in and snapshots (tested against a fake GitHub), the HTTP lab worker (tested over real local HTTP), the Docker executor (tested with a fake `docker` command, and tried by hand with a real Docker on the demo repositories and a stand-in model), the local model client and model source review (tested against a local fake server). The input-logging check runs the real demo apps in tests, but with stand-in writers instead of local models. |
| Built and unit tested, with only a first few questions asked of a real Hermes and model | The Personal agent section: one personal agent per user, a Hermes agent about all of their projects. The section also works without an agent, with answers from the records. |
| Built, and run against a real Hermes with a stand-in model | Project agents, behind the per-project assistant: one Hermes agent per user and project, each with its own home and memory. Twelve more tests drive a real Hermes Agent 0.19.0 gateway (run them with `REAL_HERMES_BIN`); a thirteenth, for a personal agent, is written but has not been run. Not yet run against a real model. See [deploy/hermes](deploy/hermes/README.md). |
| Built, and run with real Docker and a real Hermes with a stand-in model | One container per user for the Hermes agents (`AGENT_ISOLATION=containers`, off by default): each user's agents in a container of their own with its own storage, key and private network, behind an agent door that is the only way in and the only way out to the model. Twelve tests drive real containers (run them with `REAL_AGENT_IMAGE` and `REAL_DOOR_IMAGE`), including a look from inside one user's container for a way to another's, to the machine or around the door. Needs Docker 28 or later. Not yet run under rootless Docker or with a real model. See [deploy/hermes](deploy/hermes/README.md#one-container-per-user). |
| Built and tested here, the agent host's part not yet run on a real install | The Stats page (`/stats`): each user's agent memory (read-only), storage used and token use. The token counts of agent answers rest on what Hermes Agent 0.19.0 reports with a finished run, which was read in its source and not yet seen from a real run with a real model. The read of a stopped container's storage ran against a real Docker with the real agent image (`tests/hermes/real-stats-read.test.ts`). |
| Not built | Deployment scripts, a reverse proxy or TLS setup, any check beyond the five listed below. |

## Requirements

- Node.js 22.18 or newer in the 22 line (developed on 22.23). The code is TypeScript that Node
  runs directly; there is no build step.
- SQLite comes from `better-sqlite3` 13.2.0, which ships prebuilt binaries for Linux (glibc and
  musl), macOS and Windows, each on x64 and arm64. The Linux glibc binaries need **glibc 2.34
  or newer** and a `libstdc++` from GCC 11 or newer (`GLIBCXX_3.4.29`). Older hosts, such as
  RHEL 8 with glibc 2.28, need the native build below.
- Live mode only: a GitHub App, Docker on the lab machine, and optionally an OpenAI-compatible
  model server on your own hardware.

## Quick start (fixture mode)

```sh
npm ci --ignore-scripts
npm run check:runtime # verifies Node, TypeScript support, and SQLite
npm start            # http://127.0.0.1:3000, fixture mode, no configuration needed
```

`--ignore-scripts` is deliberate. npm runs an implicit `node-gyp rebuild` for `better-sqlite3`
even when a prebuilt binary is present. On a host with Python and a compiler that step builds
nothing, but without Python it fails and stops the install. The only other package with an
install script is `fsevents`, an optional macOS file watcher used by development tools in
watch mode; neither the site nor `npm test` uses it.

The Node version alone is not enough: some Linux distribution builds omit Node's native
TypeScript support, so even a sufficiently new Node cannot run the site's `.ts` entrypoints.
`npm run check:runtime` tests actual execution and SQLite before startup. The npm website,
development and agent-migration commands run this check automatically; the worker, agent
manager and traffic preflight check TypeScript without requiring SQLite. Direct `node` commands
bypass these checks.

As a temporary alternative, the following explicitly downloads or reuses a pinned Node binary
through npm and uses it only for that command; it does not replace system Node. It requires
network access if the package is not cached and uses npm's package cache:

```sh
npx --yes --package=node@22.24.0 -c 'npm run check:runtime && npm start'
```

For a long-running deployment, use an appropriately installed, trusted Node build with native
TypeScript support instead of relying on a one-off download. The runtime check never downloads
or installs Node itself.

If `npm run check:sqlite` fails (for example `GLIBC_2.34' not found` on an older Linux), build
SQLite on the machine instead. This needs Python 3, `make` and a C++ compiler that accepts
`-std=c++20` (GCC 10 or newer), and takes a few minutes:

```sh
npm run build:sqlite # compiles node_modules/better-sqlite3/build/Release/better_sqlite3.node
npm run check:sqlite
```

A compiled binary is used in place of the prebuilt one. Run `npm run build:sqlite` again after
every `npm ci`, which removes it.

Fixture mode has two built-in users (Alex and Blake), three demo repositories, an in-process lab
that really starts the demo apps as local processes, and no model unless you name local models
for the input-logging check (see the last step of the demo path). Every page carries a
"Fixture mode" banner, and fixture records are kept in their own database file.

```sh
npm test             # 3,504 tests, about a minute
npm run typecheck
```

### The demo path and what to expect

1. Sign in as Alex and add `fixture-lab/demo-shop`. The review form says that 2 of 4 checks can run
   and leaves the other two unticked: the repository has no `bugfinder.json`, and fixture mode has
   no model.
2. Tick "Model source review" as well, and start a review of commit `a1f3c5e` ("Add sign-in with a
   session cookie").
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
   start, so the assertion ends as **Error (no verdict)** with the errors the app printed, and no
   finding changes.
6. Add `fixture-lab/demo-notes` (a Python app) and choose commit `3b9d1f5` ("Ask for a password
   before the notes are exported"): the form says that 1 of 5 checks can run on it, and only
   Committed secrets is ticked. Review it: the check is **Flagged (suspicion from source)** at
   `app.py` line 9, without showing the password. On `7e1a3c5` ("Read the export password from the
   environment") the finding becomes **No longer flagged**.
   Then tick only "Session cookie is HttpOnly" and "Cookie settings in source" and review it all the
   same: both end as **Unsupported (did not run)**. The run page opens with "0 of 2 checks gave a
   verdict", and the project shows the review as **Finished, no verdict**.
7. Open the assistant and ask "What changed since my last run?". The answer comes from the
   stored records and cites run and finding ids.
8. Open "Personal agent" in the header and ask "What changed?". The answer comes from the
   stored records of every project you added and cites run and finding ids. The page says that
   fixture mode has no personal agent. Press "+ New chat" and ask something else: the two
   questions are now two chats in the list on the left, each with its own conversation.
9. Sign out and sign in as Blake. Alex's project, runs and findings answer 404, exactly like
   ids that do not exist, and Blake's "Personal agent" page shows none of Alex's conversation.

Generated input not in captured output (needs local models): start the site with a model server
and the models that should write the traffic, for example

```sh
MODEL_BASE_URL=http://127.0.0.1:8080/v1 TRAFFIC_MODELS=first-local-model,second-local-model npm start
```

then add `fixture-lab/team-notes` and review its commits with "Generated input not in captured
output".
Without `TRAFFIC_MODELS` this check ends as **Skipped (did not run)**.

Before the first real-model review, an operator can check the configured server and traffic
models without starting the website or a lab job:

```sh
MODEL_BASE_URL=http://127.0.0.1:8080/v1 TRAFFIC_MODELS=first-local-model,second-local-model npm run check:traffic-models
```

Use your actual endpoint and model names in place of the examples. The command also reads
`.env` when present, including `MODEL_API_KEY` if the server needs one; never put a real key
in a command or the repository. It sends one short synthetic request to each configured model
in order, reporting results as Model 1, Model 2, and so on, in `TRAFFIC_MODELS` order. It reports
whether it received usable text and how long that took, and returns a nonzero exit code if
configuration or a request fails. `MODEL_TIMEOUT_MS` applies to each model separately. It does
not download models or start automatically. If an API key is configured, HTTP sends it without
TLS: use HTTPS or a trusted encrypted connection such as an appropriately configured Tailscale
network, and never expose the endpoint publicly without suitable access controls.
It sends the requests to the configured endpoint: an OpenAI-compatible response does not prove
that the endpoint is local or private. One response per model is a connectivity check, not a
guarantee of realistic traffic, model quality, full-review speed, or an app's security.

- `e5f7a9b` ("Add sign-in and a form for new notes"): **Failed**. Three findings open: the note
  title, the note body and the sign-in password all appear in the app's output. Each finding
  shows what every model wrote, as which kind of user, and the log lines with the markers and
  the password masked.
- `f6a8b0c` ("Stop logging request bodies"): **Passed**. All three findings become
  **Verified fixed**. The report says what that rests on: the generated entries were not found in
  the captured output of this commit, which is not proof about all user input.
- `0a7c9e1` ("Move note storage into its own module"): the app does not start, so the check
  ends as **Error (no verdict)** and no finding changes.
- `fixture-lab/demo-shop` has no `bugfinder.json`, so on that repository the check ends as
  **Unsupported (did not run)** and no model is asked anything.

## How it fits together

```
browser ── website (src/server.ts) ──────────── GitHub (read-only, user-to-server tokens)
              │  SQLite store, sessions, findings, assistant
              │  job contract v1 over HTTP, shared secret
           lab worker (src/lab/worker-main.ts) ── Docker (no network, read-only, limits)
              │                             └──── npm registry (locked packages, only downloads)
              │
           local model (optional, OpenAI-compatible, your own hardware)
              ▲
           Hermes gateway + agent manager (optional): one project agent per user and project,
                                                         and one personal agent per user
```

- The **website** holds every record and makes every decision about findings. It prepares a
  snapshot of the chosen commit and hands the lab a job.
- The **lab worker** runs only checks from the catalog, against only the snapshot named in the
  job. It takes no URLs, commands or free text from users.
- The **model** is optional. Without it the assistant answers from the records and says so, and
  the model source review reports that it did not run. There is no cloud fallback.
- **Traffic models** are optional too: one or more models on the same model server, named in
  `TRAFFIC_MODELS`, that write the user input for the input-logging check. They only write
  text. The lab decides the outcome from what the app printed.
- **Hermes agents** are optional. With a Hermes gateway and the agent manager configured,
  each user's assistant for a project is answered by a project agent: a Hermes agent for that
  user and project, with its own home and memory. It gets the project's records with every
  question, has no tool but its memory, and can explain a result but never decide one. Each
  user also gets one personal agent for all of their projects (see below), held to the same
  rules. Set-up and limits are in [deploy/hermes/README.md](deploy/hermes/README.md).

More detail, including the rules the code is held to, is in
[docs/architecture.md](docs/architecture.md).

## The warning before a review

The review form says which checks can run on the chosen commit before anything is started. A check
that would end without a verdict starts unticked, with the reason under it. It can still be ticked:
this is a warning, and it changes nothing about how a review runs.

- **The commit**: the website lists the commit's files through GitHub and reads `package.json`,
  `bugfinder.json`, the npm lock file and `.gitattributes` at its root. The rules are the lab's own code, so the form and
  the report say the same. What a commit means for the checks is kept in the website's memory, so
  each commit is asked about once.
- **Dependencies**: for an app that has any, the form says whether its lock file is one the lab can
  install from. Nothing is downloaded for that, so a package that is too large, or that the registry
  does not have, shows only in the review. The worker also says whether it installs packages at all
  (`LAB_INSTALL_DEPENDENCIES`). A lock file of more than 1 MB is not looked at beforehand.
- **The model**: the website asks the lab worker (`GET /v1/models`), because the worker is what
  uses the models. The worker asks each model server for its list of models, with a limit of three
  seconds, and gives the same answer again for five. An answer shows that the server is there. It
  does not show that the model is loaded or how well it works.
- **Not known**: when GitHub or the lab does not say in time, or the worker is from before it could
  say, the form says that it is not known, and the check stays ticked.
- "Can run" is not a promise of a verdict. The app can still fail to start, or answer the sign-in in
  a way the check cannot read.
- The buttons that review the newest commit without choosing it (see "After a fix") start at once
  with the checks they name. The warning is not shown on them, only in the form.
- When another commit is chosen, `public/review-preview.js` fetches the list of checks again. Without
  scripts a button does the same. `/projects/<id>?commit=<full commit id>` opens the form with that
  commit chosen, when it is among the commits listed.
- The boxes that start ticked belong to one commit, so a review of another one does not start with
  them. The form names the commit its list is for (`checksFor`), and **Start review** waits until the
  list of the chosen commit is there. When the list cannot be loaded, the page says so and offers to
  try again. A form that is sent all the same, for example without scripts, starts nothing: the page
  comes back with the checks for the chosen commit.

## Waiting, cancelling and the limit

The lab runs one review at a time, for everyone on the site.

- **Place in line**: the page of a waiting review says how many reviews are ahead of it, the running
  one included. It never says whose they are. `run.jobsAhead` in `GET /api/v1/runs/:runId` is the
  same number.
- **Cancel**: the page of a waiting or running review has a **Cancel review** button
  (`POST /api/v1/runs/:runId/cancel` with the `x-csrf-token` header). A waiting review ends at once.
  A running one ends when the lab has stopped it. A cancelled review keeps no results, not even of
  the checks that were done, and changes no finding.
- **Limit**: one user can have 3 reviews waiting or running at a time, over all of their projects
  (`MAX_ACTIVE_REVIEWS_PER_USER`). One more is refused before anything is downloaded or recorded, with
  the status 429 and the code `review_limit` on the API. The project page lists the user's reviews in
  progress, of every project, each with its place and a cancel button.

## What a finished review says

A review finishes when the lab is done with it, also when every check was skipped or could not
run. So a finished review is never shown as "Finished" alone:

- Its page opens with how many of its checks gave a verdict ("1 of 4 checks gave a verdict"), what
  those reported, and why each of the others gave none.
- The lists of runs and of projects, the "Personal agent" page and the exports show the same count.
  A review in which no check gave a verdict has the state "Finished, no verdict".
- "No open findings" says so when checks gave no verdict on the commit that was reviewed last, or when
  no review has finished yet.
- **Several reviews of one commit** count together, check by check: a review with one check, such as
  "Check the fix", says nothing about the checks it did not have. So the project page keeps saying
  that the newest commit has checks without a verdict until each of them gave one, in whichever
  review. A verdict is not taken back by a later review that could not tell. The page also has a
  button that runs only the checks that are still without a verdict.

Passed, Failed, Flagged and Nothing flagged are verdicts. Skipped, Unsupported and Error are not, and
neither is a stored pass of an earlier check version that could pass without proving it. The count
says how many checks came to a result, not how much of the app they cover.

## Model and token use of a review

While a review runs, and afterwards, its page has a **Model** block with one entry per local model
the checks used: whether it is answering a request right now, how much of its context window the
largest prompt took, how many calls it answered, and the input, output and total tokens. Cached
and reasoning tokens are shown when the model server reports them. `GET /api/v1/runs/:runId`
carries the same numbers as `run.modelUsage`.

- The counts come from the model server with each reply. When a reply gives no total, its input
  plus its output is used. While a model is still writing, the page shows only the estimated size
  of the prompt, marked as an estimate.
- A review that used more than one model also gets a line with the sum over them.
- Replies without token counts are listed as not counted. Calls that failed, timed out or were
  cancelled are not counted at all.
- The window is the configured `MODEL_CONTEXT_TOKENS` (not something the model reports) and
  belongs to `MODEL_NAME`. For another model named in
  `TRAFFIC_MODELS` the size is not known, so no percentage is shown.
- When the lab worker restarts in the middle of a review, the counts start again with the next
  attempt and the page says so.
- Answers of the assistant and of the Hermes agents are not part of a review, so they are not
  in this block. The Stats page counts them (see below).

## The personal agent

The site has two places to ask questions. Both answer from the stored records, and neither can
change a result.

| | Assistant | Personal agent |
|---|---|---|
| Where | On each project (`/projects/<id>/assistant`) | "Personal agent" in the header (`/agent`) |
| About | That project only | All of the user's projects in the site's current mode |
| Who answers in live mode | The user's project agent, else the local model, else the records | The user's personal agent, else the records |
| Memory | Kept per user and project | Kept per user, across their projects |
| Conversation | Separate chats per user and project | Separate chats per user |

- The personal agent is a separate Hermes agent with its own home and memory. It does not share
  either with the user's project agents or with any other user.
- Each question is sent with the records of every project the user owns, as far as they fit in
  the agent's context budget. Run and finding ids in an answer become links only after the same
  citation check the assistant uses.
- Each of those links also names the project its record belongs to, taken from the stored record
  and not from the agent's words. The site checks that every cited record is the user's own, and
  checks stated results against the cited records. It cannot reliably read which project a
  sentence is about, so repository names never support or contradict a statement. They only add
  doubt: a statement that names a project (or follows the mention of one) and rests on another
  project's record is kept with the "not checked" note. So is every reply that cites a record and
  holds a sentence the records were not found to support, in the assistant and here alike.
  A pass stored by an earlier version of a check that could report one without proving it is
  called unconfirmed in both places, and supports no statement that something passed or was fixed.
- Both places keep separate chats. The past chats are listed beside the open one, newest
  first, each with its title, the time of its last message and its number of messages. "+ New
  chat" starts an empty one, which is stored with its first question and named after it. A chat
  can be renamed, deleted with its messages, and found again with the search box, which looks
  in titles and in message text and opens the chat at the message it found. A chat shows its
  newest 50 questions with their answers, and links to the ones before them. A question is sent
  with the earlier exchanges of its own chat only. The agent, its memory and the line of
  questions stay one per user (or per user and project), so a new chat is a fresh conversation, not a fresh agent. Conversations from before
  chats existed are kept as one chat called "Earlier conversation". A page that was already open
  when chats were added still works: its question goes to that chat, and if that chat was
  deleted, the page asks which chat is meant before anything is stored or sent. On a narrow
  screen the list folds behind a "Past chats" button.
- In fixture mode, and in live mode without an agent host, the page says that no personal agent
  answers, and answers come straight from the records. The bare local model never answers here.
- Questions wait in line. A question shows in the conversation as soon as it is asked, marked
  as being answered or with the number of questions ahead of it, and the next one can be asked
  meanwhile. One user's questions are answered one after the other, so each is sent with the
  answers before it, and the agent host answers one question at a time on the whole site, for
  project agents and personal agents alike, in the order the questions came. The page fetches
  the conversation again every few seconds while a question waits (`public/waiting.js`;
  without it a "Check now" link does the same). The line is kept in the
  website's memory. When the site is stopped normally, questions without an answer are answered
  from the records and say that the site was restarted; after a crash they are shown as not
  answered. Neither is asked again by itself.
- When the agent gives no reply, the conversation shows an outage notice and then an answer from
  the records. This is the case when the agent cannot be reached or set up, does not pass the
  checks made before a question, or when its run fails, times out or ends without an answer.
- A user with ten questions unanswered gets the next one answered from the records, with the
  reason and no outage notice: nothing is down, the line is full. The same happens when 40
  questions are unanswered on the whole site, and to a question that has waited for its turn for
  as long as an answer may take (`MODEL_TIMEOUT_MS`, 10 minutes by default).
- When a reply came back but cannot be shown (it was empty, cut off, or contradicted by the
  records it cited), or the question was too large to send, there is no outage notice. The
  answer comes from the records and begins with the reason.

This section is new. It is covered by unit tests with stand-ins. On a live install its first
questions were answered by a real Hermes agent and model; nothing more systematic has been run
there.

## Your stats

"Stats" in the header (`/stats`) shows a signed-in user three cards about their own account.
Whose stats they are follows from the session alone: the address takes no name, and the page has
no form and no other route, so nothing on it can be changed from the site.

| Card | What it shows | Where it comes from |
|---|---|---|
| Agent memory | What the personal agent and each project's agent have written down to remember, entry by entry, and how full each memory file is (Hermes allows 2,200 characters of notes and 1,375 about the user). | Read from the agent host by the agent manager, on request. |
| Storage | How much the user's agents hold on the agent host, against `AGENT_STORAGE_CAP_MB` when agents run in containers. With agents as profiles there is no limit, and the size is that of all of the user's agent homes, also of the projects whose memory is not shown. | Measured by the agent manager when the page is opened (kept for a few seconds while a container runs, for some minutes while it is stopped). |
| Token use | Input, output and total tokens over the last 7 days, the last 30 days and all time, for reviews, the personal agent and the project assistants. | Reviews: added up from each run's stored model use. Answers: one row of numbers per answer in the table `token_use`, written when a model or an agent answered, also when the answer could not be shown. |

- Each card loads on its own. When the agent host does not answer, the two cards that need it
  say so and the token card is still shown. In fixture mode there are no agents, and those two
  cards say that.
- A storage size that may leave something out is shown as "at least" so much, without the bar
  against the limit.
- The website never reads the agent host's files. It asks the agent manager with names it
  derives itself from the signed-in user's id and the ids of that user's own projects; nothing a
  browser sent is part of the request. The manager's two stats routes only read (see
  [deploy/hermes](deploy/hermes/README.md#the-read-for-the-stats-page)).
- Opening the page never starts a user's container. A stopped container's storage is read from
  a short-lived container that has the storage read-only and no network.
- Memory is shown as text. What an agent wrote is never treated as markup.
- Token counts of answers start with the release that added this page: earlier answers were not
  counted, and the page says since when it counts. The table holds numbers only (no question or
  answer text) and stays when a chat is deleted. An answer that came without counts is listed as
  not counted instead of as zero.
- An agent's run that ended without a usable answer (empty, cut short or failed) is counted when
  the agent host reports what it used, even if that comes after the site gave up on the run.
  Hermes 0.19.0 reports it for runs that completed, not for ones that failed or were stopped:
  those, most timeouts among them, are not in the numbers. A reply of the local model without any
  text counts too when the model server sent its token counts along.
- A review adds the numbers the lab reported for its latest attempt. A review that asked for a
  check that uses a model but has no numbers (it ran before they were recorded, or on an older
  lab worker), whose stored numbers cannot be read, or that was interrupted and started again
  makes the sum of its period, and the "All together" sum, partial. The card then says how many
  such reviews there are, and shows "not counted" instead of a zero when there is no sum at all.
- The page reads the personal agent and the first 31 projects' agents, and says so when a user
  has more.
- A further stat is a new source in `src/stats/` (see `StatSource` in `src/stats/index.ts`), a
  new member of `StatData` in `src/core/ports.ts` and its view in `src/web/views/stats.ts`.

## The page of a finding

A finding's page shows what the review that saw it last stored about it: the file and line, the
line of code, what is wrong, the suggested fix, and the rest of the evidence. In live mode it links
to that line on GitHub, at the commit of that review, so the link still fits after the branch moved
on (reading a private repository there needs a GitHub account that can). A finding from a check that
runs the app has no line: its page names the step of the test and links to the commit.

- Only the flagged line is stored, redacted, and at most 300 characters of it. The page never reads
  the source again; the code around the line is behind the link.
- Demo repositories are not on GitHub, so fixture mode shows no link.

## Marking a finding as not a problem

An open finding, or one that requires verification, can be set aside on its own page with a
reason and an optional note of up to 500 characters:

| Reason | For | When a later review reports it again |
|---|---|---|
| The finding is wrong | The check misread the code or the app | It stays marked |
| It no longer applies | What was flagged is gone, but no review can close the finding | It is open again, unless the review was of the commit it was last seen on |
| It is true, but fine here | Demo code, or something the app does on purpose | It stays marked |

- The mark is the owner's judgement and not a result. The finding keeps the status the evidence
  gives it, reviews go on recording what they see of it, and one can still resolve it. Nothing
  calls a marked finding fixed.
- Marked findings have a list of their own on the project page and are not counted as open there,
  in exports or by the assistants. An export has them after the open ones, with the reason and the
  note, so do not write anything into a note that a reader of the export should not see.
- "Bring it back" on the finding's page takes the mark off. The history on that page shows
  every mark, why it was set and what ended it.
- A mark is on one finding: one item of one check. When a check finds the same problem in another
  place, that is another finding.

## Exporting a report

"Export report" on a run page, and "Export all findings" on a project page, give the whole
report as one block of Markdown to paste into a chat, an issue or a document.

| Address | What it gives |
|---|---|
| `/runs/<id>/export` | A page with the text in one box, a Copy button and a download link |
| `/runs/<id>/export.md` | The same text as a file |
| `/projects/<id>/export`, `/projects/<id>/export.md` | The same pair for every finding of the project |

- A run export has the commit and state of the review and then each bug on its own: severity,
  state now, whether it is proven by a test or suspected from source, where, expected and
  observed, all stored evidence, and its history. Events of the same type in a row share one line
  of the history, with their number and the first and last of them. Then come the findings the
  review fixed or no longer flags, every check that was asked for with its outcome, the model use
  the run page shows, and what the report does not cover: what each check does not test, files
  that were not read, and checks without a verdict. A run that failed or is still active can be
  exported too, and the text says so. It also says so when the lab could not be reached.
- Each earlier finding stands in one place of a run export, by what the records say at that
  moment. A pass that counted as a fix only once GitHub confirmed how the commits relate is
  listed as a fix, with the date of what was recorded before. A fix that does not stand any more
  (the finding was opened again, or an earlier review settles it) is not counted, and is listed
  with its date and the state now. One whose evidence turned out not to show a fix stands under
  "Withdrawn verification history". The run page follows the same rule.
- Addresses in the text begin with `PUBLIC_BASE_URL`, so they work outside the site.
- A project export has every finding, open ones first, then those marked as not a problem, with the evidence of the review that last
  saw it, and the limits of the latest finished review.
- The excerpts are the stored evidence, which was redacted before it was stored (see the limits
  of that under Security notes). The export never reads the source again.
- Text from the repository or a model is escaped so that it stays text, and every excerpt is in a
  fenced block that its content cannot close. That keeps the document's structure intact. It does
  not stop an AI from acting on words it reads, so each bug says that its excerpts are quoted
  material.
- The Copy button needs `public/copy.js`. Without scripts the text can be selected by hand or
  downloaded.

## Checks

| Id | Kind | What it does |
|---|---|---|
| `session-cookie-httponly@1` | assertion (runs the app) | Starts the app from the snapshot, signs in with a synthetic account (`POST /login`), and checks that every cookie set by the sign-in response carries `HttpOnly`. It gives a verdict only when the sign-in is confirmed: the page the sign-in redirects to (else `/`) must accept the request with those cookies and turn it away (redirect, 401 or 403) without them, and also with the cookies of a second sign-in made with a wrong password. After that the right password must open the page once more, so that a locked account is not read as a refused password. Otherwise the result is an error, never a pass. Cookie values are never stored. |
| `input-not-logged@4` | assertion (runs the app, needs local models) | Local models play four kinds of users (new user, power user, messy paste, other language) and write text for every form field declared in `bugfinder.json`. The lab signs in with a synthetic account, posts that text with a unique marker in each entry, and fails the check if a marker or the sign-in password appears in the app's stdout or stderr. The text of an entry found without its marker gives no verdict, and neither does an entry that the app did not answer the way `bugfinder.json` declares for one it takes. A pass is evidence about these entries only, not proof about all user input. |
| `cookie-flags-source@1` | source review (rule based) | Reads JavaScript and TypeScript files and flags places where a cookie appears to be set without `HttpOnly`. |
| `committed-secrets@1` | source review (rule based) | Reads every text file, in any language, and flags passwords, keys and tokens that are written into it (see [Committed secrets](#committed-secrets)). Needs no model and starts nothing. The value itself is never stored or tried. |
| `model-source-review@1` | source review (local model) | Asks the local model for concerns, and keeps only those whose file and line match the real source. |

Only an assertion can pass or fail. A source review can only flag or not flag.

**After a fix:** there are two ways to review the newest commit without choosing it by hand.

- An unresolved finding's page has a **Check the fix** button, unless you marked the finding as not
  a problem. It runs only the check that found the problem, on the newest commit of the default
  branch, and opens that review. The finding closes under the same rule as with any other review.
  The button starts nothing while the newest commit is one the problem was seen on, and opens the
  review that is already under way when there is one.
- The project page says how many commits came **since your last review** and offers to repeat that
  review, with the same checks, on the newest one. A review that did not finish does not count, and a
  review with fewer checks does not hide that the other checks have not seen the newest commit. GitHub
  counts the commits; when it cannot, or when the reviewed commit is not on the branch any more, the
  page says so instead.

**Findings closed by an older version:** a pass closes a finding only when its stored evidence
shows that the item was looked at. These do not, and a comparison calls them "not evaluated":

- a result of version 1 or 2 of `input-not-logged`, which could report a field satisfied after a
  sign-in redirect that the app had not completed (version 1 also on output that was cut off);
- a result of version 3 for a form field: it counted every success or redirect, other than one to the
  sign-in, as an entry the app had taken, also the form shown again with an error. What version 3
  says of the sign-in password still counts;
- a result that looked only for the markers of an entry and not for its text;
- a pass of the first releases of `session-cookie-httponly@1`, which did not confirm the sign-in;
- a source review that does not say which files it read, or that did not read the file;
- a model source review that was asked about another line than the one the problem was flagged on;
- a review by `committed-secrets` that still found a secret under the same name in the file, when it
  is not on record which of them was taken out.

When the website starts, the stored findings are brought in line with this once. One that such a
result had closed is shown as "Verification required": its history keeps the old event, marked as
invalidated, and says why it was withdrawn and that this is not a new failure (see the database
upgrade instructions below). Run the check on the newest commit to settle it. Problems such
results reported still count.

Results keep the words of the lab version that ran the check. Where an older version of
`input-not-logged` said more than it had looked for, pages and exports show a sentence written
from the stored evidence instead. An older worker refuses version 4 jobs, so the website offers
this check only once the worker is updated too (see "Upgrade order" under the job contract).
Results of version 1 to 3 jobs that finish after the website was updated are still stored, under
their own version and with its limits. For disposable demo data, a fresh `DATA_DIR` and new
reviews are simpler; that does not delete the old data.

Supported stack for the assertions: `node-server-js@1`, a `server.js` at the repository root.
An app with dependencies, such as an Express app, also needs a `package-lock.json` (see below).
Anything else is reported as unsupported.

### What an app may write

The lab starts an app in a copy of its source, so it can create a small database, or files in a
`data` or `uploads` folder, next to its code. The copy is in the container's memory: 96 MB with the
source in it, counted towards `LAB_APP_MEMORY`. Each check starts from a fresh one, and nothing
written there reaches the lab machine, the source reviews or a report. `node_modules` stays
read-only, also a committed one.

An app whose own source is larger than 32 MB or 5,000 files, or holds a native program or module
outside `node_modules`, is not copied. It starts from its read-only source, and works when it writes
to `/tmp` only.

### Apps with dependencies

The lab worker installs the packages of an app itself. It never runs npm, git or a script of the
repository or of a package:

- It reads `package-lock.json` (or `npm-shrinkwrap.json`) at the repository root as data, in the
  format of npm 7 or later, and takes what an app needs in production on Linux.
- It downloads exactly the files that the lock file names, from `https://registry.npmjs.org` and
  nowhere else, follows no redirect, and uses a file only when it has the SHA-256, SHA-384 or
  SHA-512 hash that the lock file gives.
- It unpacks them as it unpacks a snapshot (regular files and directories only, nothing outside
  the package's own directory) next to a copy of the source, and mounts that copy read-only in the
  app's container. A program that a package brings stays one: a file that its archive marks as
  executable, or that the lock file names as a command. Code of a package runs there for the first
  time, when the app loads it: without a network, and with the same limits as the app.

These end as **Unsupported**, with the reason: no lock file, a lock file that does not match
`package.json`, a lock file of yarn, pnpm or bun, workspaces, and packages from git, a local
folder or another registry. So do more than 1,500 packages, 25 MB for one download, 200 MB for all
of them, and 500 MB or 60,000 files unpacked. A download that fails, or has another hash, ends as
**Error**. The source reviews run in all of these cases, and do not read the packages.

Install scripts do not run, so a package that compiles or downloads something in one works only
when it also ships what it needs ready-made. When an app with such packages does not start, the
result names them. The packages are downloaded again for each review, and the names of those it
needs reach the npm registry, also for a private repository. `LAB_INSTALL_DEPENDENCIES=false`
on the worker turns all of this off: apps with dependencies are then unsupported. Fixture mode
never installs packages.

### Committed secrets

`committed-secrets` reads every text file of the commit, also of apps the lab cannot start, and
flags three kinds of places:

- **Keys in a known format**: AWS, GitHub, GitLab, Slack, Discord, Stripe, OpenAI, Anthropic,
  OpenRouter, Google, npm, PyPI, Hugging Face, SendGrid, DigitalOcean, Databricks, Shopify, Supabase,
  Atlassian, Linear, Telegram, age, and private key blocks. Obvious samples (`ghp_xxxx…`) and keys
  that are made to be seen (Stripe `pk_`, Supabase `anon`) are left alone.
- **Values given to a name that says what they are**: `DB_PASSWORD=…`, `jwtSecret: '…'`,
  `process.env.JWT_SECRET || '…'`, `define('DB_PASSWORD', '…')`. Placeholders, references to the
  environment, field names and common defaults (`postgres`) are left alone.
- **Passwords in addresses and connection strings**: `postgres://app:…@db.example.com`.

What to know about it:

- The value goes nowhere: not into the evidence, the export or a prompt, and no digest of it either,
  because a digest confirms a guessed password. The evidence shows the line up to the value. The lab
  never tries a value, so a finding does not say that it works.
- A finding is known by its file, its rule and the name of the setting. Replacing the secret by another
  one in the same place keeps the finding open; reading it from the environment ends it as "No longer
  flagged".
- Two secrets that a file has under one name are two findings, told apart by the names of the blocks
  they stand in (`production:` and `staging:`). When one of them is taken out, that one ends and the
  other keeps its finding, with its history and its mark. Without such names only their order tells
  them apart, so it cannot be told which one was taken out: no finding of that name ends then while
  the file still has a secret under it, and a comparison says why.
- **"No longer flagged" does not make a leaked secret safe.** Only the files of the chosen commit are
  read. The old value stays in the history of the repository until it is revoked.
- In tests, examples and documents only known formats are flagged, one step less serious. Lock files,
  binary files and files over 256 KB are not read; the last count as not reviewed.
- One result lists at most 50 places, the most serious first. When there are more, it closes no finding.

### Declaring inputs: `bugfinder.json`

The input-logging check only submits routes a repository declares in `bugfinder.json` at its
root. It never guesses routes. Without the file, or with an invalid one, the check is
unsupported.

```json
{
  "version": 1,
  "signIn": { "path": "/login", "usernameField": "username", "passwordField": "password" },
  "inputs": [
    {
      "path": "/notes",
      "label": "New note",
      "fields": ["title", "body"],
      "accepted": { "status": 303, "location": "/notes" }
    },
    {
      "path": "/contact",
      "fields": ["message"],
      "fixed": { "email": "lab@example.com" },
      "accepted": { "status": 200, "text": "<h1>Thank you for your message</h1>" }
    }
  ]
}
```

- `signIn` is `null` for an app without sign-in. Otherwise the app must accept the synthetic
  account it gets in `LAB_SYNTHETIC_USER` and `LAB_SYNTHETIC_PASSWORD`, set a session cookie,
  and let the lab confirm that the cookie signs it in: either the page the sign-in leads to
  accepts the cookie and turns a request without it away (a redirect, 401 or 403), or the first
  declared route accepts a post with it and turns away the same post without it (a redirect to
  the sign-in path, a client error such as 401, 403, 404 or 422, or a redirect where the
  signed-in post got a success status). After the inputs the lab signs in with a wrong password,
  which must be turned away in the same way, and with the right one again, which must be accepted.
  Up to four of these posts are made, with the text `lab control request` and a number in every
  field of `fields`, and the values of `fixed`; a route stores those it accepts. Otherwise the check
  has no verdict, since the posts may never have been processed.
- Paths are same-origin paths such as `/notes`: no host, query, `.` or `..`. At most 5 inputs
  and 8 fields in all. Field names `__proto__`, `constructor` and `prototype` are refused.
  Every input is posted as a form (`application/x-www-form-urlencoded`) with the session
  cookies from the sign-in, once per kind of user.
- `accepted` is what the app answers when it takes an entry. A form that refuses an entry is often
  shown again with a success status, or redirects back with an error, and what an app does with an
  entry it refused says nothing about one it takes. So a field passes only when every entry of it was
  answered this way. Without `accepted`, or with another answer, a run without a leak has no verdict,
  and its reason says what the app answered and what to add to `bugfinder.json`. A leak fails the
  check either way. An address in that reason keeps only the words that many apps use in addresses
  and the ones `bugfinder.json` has: `*` stands for an id, and `[hidden]` for any other part, which
  could be a name, an email address or a token. Write such a part as the app sends it.
  - `status` is a number from 200 to 399.
  - `location` is needed for a redirect (300 to 399): the path and query it leads to, compared
    exactly. A `*` stands for an id, without `/`, `?` or `&` in it: `/notes/*`. An id has a digit in
    it, or is new for each entry and as long as the others (`aBcDeFgH`). So `/notes/*` does not cover
    a page such as `/notes/new` or `/notes/error`, where an app may send an entry it refused. A
    redirect to another host never counts.
  - `text` is needed for status 200, and may be given for other success statuses: a text that only
    the page after a taken entry shows, exactly as it is in the HTML, with a letter or a digit in it.
    The lab looks for it in the first 256 KB of the page and keeps nothing of the page. Choose one
    that nobody would type in the form, for example with its HTML tag: a form shown again repeats
    what was typed, so a text that is also in an entry or a `fixed` value gives no verdict.
  - An app that answers a refused entry in just the same way, or with another number where the `*`
    is, cannot be told apart from one that took it.
- `fixed` is for fields that need a certain form, such as an email address, a number or a choice: the
  lab sends the value you give, as it is, and does not test that field. At most 10 for each input, each
  a text in quotes of at most 200 characters, and none that `fields` lists too. Use made-up values:
  they are in your repository.
- Every declared route must answer with a success or a redirect, other than a redirect to the
  sign-in path. If one does not and nothing leaked, the check has no verdict. A model that
  fails or writes nothing also ends the check with no verdict, instead of testing with less
  traffic, and so does writing that takes longer than its own deadline (a third of the job's
  time limit, at most five minutes); the job's other checks still run.

Entries are dealt to the models field by field, so every configured model writes some of them
and each field gets text from several models; with fewer entries than models, the kinds of
users come round again. Each entry is `bfm-<8 hex digits>`, the model's text, then
`ref bfm-<16 hex digits>`: the short marker at the start survives an app that logs only the
beginning of a value. Both markers are searched for in any case, as is the password. So is
every run of 24 characters of the text, or all of a shorter text (as typed, form-encoded,
percent-encoded or JSON-escaped). Runs that are mostly symbols are left out unless a text has
nothing else, and the result records how much of each text was looked for. Words found without a
marker prove nothing by themselves, because the app may print the same words on its own: they
never count as a leak, and the entry is not evaluated. That happens more often with a text of a
word or two, so the models are asked for at least four words.
What the app printed counts even when the sign-in was refused: a password or marker found then
is still reported, and nothing else is evaluated.
A password found in what the app printed before the lab sent the sign-in is reported as a
secret the app printed from its environment at start-up, not as a logged sign-in. When the lab
cannot tell when it was printed, the result says so. Log lines
kept as evidence have the markers and the password removed, and cookie values and tokens
where the lab can recognise them: after a `cookie` or `authorization` label, after the name
of a cookie the sign-in set, or in a known token format.

## Job contract v1 (website ↔ lab)

Defined, with validation, in [`src/lab/contract.ts`](src/lab/contract.ts).

| Request | Answer |
|---|---|
| `GET /v1/health` | `200` health: contract version, worker id, runner, offered checks, queue sizes |
| `GET /v1/models` | `200` for each check that needs a local model: `available`, `busy` (silent while a review waits for its reply), `unavailable` or `not_configured`. A worker from before this route answers `404`, and the website then says that it is not known. `installs_packages` says whether the worker starts apps with dependencies |
| `POST /v1/jobs` | `202` accepted (new job) or `200` accepted (same `idempotency_key` seen before) |
| `GET /v1/jobs/:job_id` | `200` status, or `404` |
| `POST /v1/jobs/:job_id/cancel` | `200` status, or `404`. No body; safe to repeat |

Every request carries `Authorization: Bearer <shared secret>`.

- A job names the repository, the commit, a snapshot id, the mode and the checks. It carries
  no credentials and no user text.
- A job is `queued`, `running`, `complete` or `failed`. A complete job has one result per
  requested check, in request order.
- Outcomes: `pass` or `fail` (assertions only), `flagged` or `nothing_flagged` (source reviews
  only), and `skipped`, `unsupported` or `error` for either kind, always with a reason and no
  observations.
- **Different releases**: fields added after the first release (so far `coverage`, how much of
  the source a source review read, `model_usage`, what the job asked of each model, `jobs_ahead`,
  how many jobs come before a waiting one, and `request_fields` of the health) are only sent to a
  website that lists them in the `x-lab-result-fields` header of its request. A website from before
  a field existed can still read the result, a result without `coverage` counts as unknown coverage,
  and a status without `model_usage` is shown as not reported. The other way round, the worker
  lists in `request_fields` of its health the added fields of a job it can read, and the website
  leaves out the others. So far that is `earlier_findings`, the known findings that the model source
  review is asked about. With a worker that does not list it the review runs without them: it
  reports what it finds and closes no earlier finding, and "Check the fix" on one of its findings
  says that the lab has to be updated.
- **Upgrade order**: update the website first, then the worker. The project page offers only the
  check versions the connected worker lists in its health answer, says which
  ones are not available, and refuses any other selection before it downloads anything. The other
  way round, an older website may ask for a check version the updated worker no longer runs, and
  the worker refuses that review. Let running reviews finish before updating the worker: it
  cannot run a check version it no longer has.
- **Database upgrade for withdrawn verification**: this is a coordinated shutdown, not a live
  migration. Stop all old website instances and all old maintenance processes that can open or
  write the database before opening it with the new version, and back up the database first.
  Do not restart any of those old processes against it while the newer store is in use. The new
  website's database lock does not protect against versions from before the lock, and there is
  no automatic detection of all old writers. Opening the new store audits historical input-logging
  resolutions, and starting the website then goes through all other findings. Unsupported fix
  claims become verification required; the original history is retained and the withdrawal is not
  a new observed failure. The audit also runs when the standalone
  `src/github/forget-approval.ts` maintenance command opens the store; stop the website and other
  database users before running that command. Deploy the compatible worker after the website; a
  reliable newer check can subsequently verify a fix.
- **Going back to an older worker**: a worker from before `model_usage` can read every job file
  this release writes: the usage of a finished job is in a file of its own next to it
  (`<job_id>.model-usage`), which the older worker leaves alone. So a finished job that the
  website has not fetched yet, or never linked to its run, is still there after such a rollback.
  The same goes for everything else that job files did not have at first: the known findings that a
  job names, what the review answered about them, and that a job is or was to be cancelled are in
  `<job_id>.added`. An older worker reports a cancelled job as failed, with the same words. Files of
  the releases that kept these things inside the job file are rewritten this way when this release
  starts, so start it once before going back from one of those. A job that waits then runs on the
  older worker without the known findings, and closes none of them. One that was to be cancelled
  while it ran is not known to be so there: it may run again, and the website repeats the
  cancellation.
- **Cancelling**: a waiting job ends at once. A running one is told to stop, stays `running` until it
  has, and only then does the next job start. Both end as `failed` with the code `cancelled` and no
  results. The website records the cancellation before it tells the lab, and repeats it with every
  sync until the job is over, so it also holds while the lab cannot be reached and through a restart
  of either side. The worker has the cancellation on disk before it confirms it: a job that it was
  stopping when it was restarted is not run again. A job that was finished first keeps its results.
  With a worker from before cancelling, the review goes on and the page keeps saying that it is being
  cancelled.
- **Duplicate submission**: the same `idempotency_key` returns the existing job. The same key
  with a different body is refused as `idempotency_conflict`.
- **Worker interruption**: jobs are kept on disk. A job that was running when the worker
  stopped is retried up to `LAB_MAX_ATTEMPTS`, then fails as `worker_interrupted`. The website
  shows such a run as incomplete, with no result for any check.
- **Time**: a job has one time limit (`LAB_JOB_TIMEOUT_MS`), and each check gets a part of what
  is left of it, so that the checks after it can still run and what it started can be removed.
  A check that uses up its part ends with no verdict of its own and the job keeps its other
  results, also when the whole job runs out of time. Within a short part the lab asks the app
  less than usual: what it did not get to is not evaluated, and a leak that it did see still
  counts. While the containers of one check are not confirmed gone, the next check that starts
  the app waits a little for that, then ends with no verdict.
- **Health**: `ok` is `false`, with a `detail`, while the worker cannot safely take a job: a
  timed-out job has not stopped, a job's result could not be saved to disk yet, or the executor
  reports that it is not ready. Queued jobs wait meanwhile. A job's state only becomes
  `complete` or `failed` once that state is saved, so a restart never changes an outcome the
  website has seen. If `ok` stays `false`, inspect its detail; uncertain Docker creation can
  require operator recovery and must not be treated as safe merely because the worker restarted.
- The website only uses an answer that matches the run it asked for (commit, key, mode, job,
  snapshot, checks in order, and each result's kind). Anything else fails the run as
  `lab_mismatch` and stores nothing.
- The website records a run, with its exact job, before it calls the lab, then links the job
  id the lab answers with. A recorded run is never removed: when the lab refuses the job, the
  person who started the review is told at once, and the run stays in the list as incomplete
  (`lab_refused`). If the answer is lost (a timeout, a restart), the next sync sends the same
  job again with the same key and links the job the lab already has. Only a refusal fails such
  a run. When the lab does not know a linked job, for example while an older worker that skips
  its job files is running, the run waits, says so, and still gets the results if the job
  comes back; after 24 hours it fails as `lab_lost_job`. A refusal speaks only for the attempt
  it answers: when two website processes overlap (an update, for example) and the other one
  linked the job, or its attempt has no answer yet or lost it, the run is kept and followed. A
  run from the release that did not keep the exact job yet can only be linked with the name
  its repository had then; if the repository was renamed since and no record holds the old
  name, the run fails as `lab_request_not_kept`, and the review has to be started again.

## Live mode

1. Create a GitHub App with **Contents: read-only** and **Metadata: read-only**, user-to-server
   tokens that expire, and the callback `<PUBLIC_BASE_URL>/auth/github/callback`. Install it
   only on the repositories you want reviewed.
2. Copy `.env.example` to `.env` in the checkout on each machine and fill it in. Do not
   commit it. `npm start`, `npm run start:worker` and `npm run start:agents` read that file
   (`node --env-file-if-exists=.env`); a variable already set in the shell wins over the file.
3. On the lab machine, pull the runtime image once (`docker pull node:22-slim` or your own
   `LAB_RUNTIME_IMAGE`). The lab never pulls images itself. Before starting the worker, adopt
   the configured `LAB_JOBS_DIR` and `LAB_WORK_DIR` as described in the first-install notes below;
   first fence and reconcile any earlier workers and outstanding Docker requests. Then run
   `npm run start:worker`.
4. On the website machine, set `APP_MODE=live` in `.env` (or start with `APP_MODE=live npm
   start`) and run `npm start`. Put a TLS-terminating reverse proxy in front and set
   `PUBLIC_BASE_URL` to the `https://` address, which also makes the cookies `Secure` and
   `__Host-` prefixed.
5. The website writes snapshots to `SNAPSHOT_DIR`; the worker must be able to read the same
   directory. Snapshots hold private source. By default the directory is `0700` and each
   archive `0600`, which works when the website and the worker run under the same account.
   If the worker runs under its own account, share the directory through a group that only
   the two service accounts are in, and set `SNAPSHOT_SHARED_GROUP=true` on the website:

   ```sh
   groupadd bugfinder-snapshots                      # once; any name will do
   usermod -aG bugfinder-snapshots <website account>
   usermod -aG bugfinder-snapshots <worker account>
   install -d -o <website account> -g bugfinder-snapshots -m 2750 <SNAPSHOT_DIR>
   ```

   The setgid bit gives every archive the directory's group, and the website then writes
   archives as `0640`: readable by the worker, never writable by it, and closed to other
   accounts. `SNAPSHOT_DIR` must be a directory of its own: with the setting on, the website
   refuses to start in live mode if `SNAPSHOT_DIR` is `DATA_DIR`, lies inside it (the default)
   or contains it, also through a link. Only the `0700` mode of `DATA_DIR` keeps the group away
   from the database. The worker's account must also be able to pass through every directory
   above `SNAPSHOT_DIR`.

   With the setting on, the website also checks these permissions, at start-up in live mode and
   before each snapshot. It refuses with a message that names the directory, and does not
   repair what it finds:

   - `DATA_DIR`, and the directory that holds the database file if that is another one, must be
     closed to the group and to everyone else (`chmod 700 <DATA_DIR>`). The website creates it
     that way but does not tighten one that already exists.
   - `SNAPSHOT_DIR` must be a directory, not a link to one, and belong to the website's account.
   - The directory that holds `SNAPSHOT_DIR` must belong to root or the website's account, and
     must not be writable by its group or by everyone unless it has the sticky bit. An account
     that can rename entries there, such as the worker's, could replace the snapshot directory.
     The same goes for the directory in which missing parents are created.

   If the website's own account made `SNAPSHOT_DIR` before the setting was turned on, the
   website opens it to the directory's group; that group must be the shared one, so run the
   `install` line for an existing directory too. When it starts with the setting on, the website
   also opens the archives of reviews that are still waiting or running, and no others. So turn
   the setting on and restart the website before the worker starts under its own account: a worker
   that takes a job it cannot read the archive of fails it as `snapshot_invalid`. If
   `SNAPSHOT_DIR` changes too, move its archives along or let those reviews finish first. Restart
   both services after changing group membership. On a shared mount the two accounts must see the
   same group id.

6. Optional: Hermes agents (project agents and personal agents). Follow
   [deploy/hermes/README.md](deploy/hermes/README.md) on the agent host, then set the
   `HERMES_` and `AGENT_MANAGER_` variables on the website. Before people you do not know
   can sign in, use the set-up with one container per user that is described there.

The npm scripts only read `.env` from the checkout they run in, and start without it when it
is missing. To run the entry points directly, or from a service manager, name the file:

```sh
node --env-file=/path/to/.env src/server.ts            # website
node --env-file=/path/to/.env src/lab/worker-main.ts   # lab worker
node --env-file=/path/to/.env src/hermes/manager-main.ts # agent manager
```

or set the variables in the service manager itself (for systemd, `EnvironmentFile=`).
`--env-file` stops with an error when the file is missing. When the website and the agent
manager run from one checkout, they share its `.env`: the website then also needs
`HERMES_BASE_URL`, because it refuses agent settings without it.

Notes from a first install on a small Linux machine:

- Use a Node build from nodejs.org. Some distribution packages of Node 22 are built without
  TypeScript support and fail with `ERR_UNKNOWN_FILE_EXTENSION` on `src/server.ts`.
- Rootless Docker works for the lab worker. Run the worker as the account that owns the
  Docker socket and set `DOCKER_HOST` to it. The worker needs Docker Engine 28.0 or later for
  checks that start the app.
- Only one worker may use a jobs directory. The worker holds `worker.lock` in `LAB_JOBS_DIR`
  while it runs and refuses to start if another live worker holds it; a lock left by a crashed
  worker is taken over. The empty file `worker.lock.guard` beside it stays (the website and the
  agent manager have such files too): the process that runs keeps it locked, which is how several
  that start at the same moment are told apart. Delete it only when nothing runs. Worker startup
  and offline scratch adoption refuse to proceed if the exclusive guard is unavailable; other
  process-lock users may still fall back to a warning. The guard is advisory, not enforced by
  Docker or older/non-cooperating processes, and does not fence commands already sent to Docker.
  Do not share the jobs directory across machines or remove/replace the guard while in use.
  Before first startup, after ensuring all older workers and outstanding Docker requests have
  been fenced and identifying all earlier scratch locations, create both directories privately
  and adopt the intended binding with Node 22.18 or later:

  ```sh
  node src/lab/scratch-binding.ts adopt /absolute/path/to/jobs /absolute/path/to/work
  ```

  This offline command acquires the worker lock; it cannot determine whether an earlier installation
  has unresolved requests. Do not adopt after losing a binding, move either directory, or replace a
  filesystem without first investigating and safely reconciling the previous state. Startup refuses
  a missing, changed or invalid binding; the recorded path and filesystem identity must match.
  At start-up and periodically the worker checks only its own containers and networks (label
  `bug-finder-worker`). It retains prior job scratch rather than assuming age or an empty Docker
  listing proves that an earlier creation request cannot still run. A creation that does not
  return a confirmed success leaves the worker unready and its scratch in place; ordinary
  confirmed-cleanup failures are retried. A normal nonzero probe exit is distinguished from
  creation failure, but a cancelled or unanswered Docker create, start, or stop operation
  may remain uncertain and require operator recovery. In particular, an app that exits just
  before a stop signal can leave an ambiguous response that keeps the worker unready.
  Scratch can contain project source and generated test input, so protect `LAB_WORK_DIR` and
  monitor its storage.

  **Recovery requires an operator:** stop the affected worker, identify its owner and retain its
  scratch. Independently fence all prior senders and intermediaries and establish that the daemon
  cannot still execute any old request; an empty listing or waiting is not proof. Only then remove
  and verify that owner's containers and networks, inspect and remove only its retained scratch,
  and restart the worker. If those preconditions cannot be established, leave the worker stopped
  and the files in place. Coordinate upgrades from older workers: they may not have retained
  scratch for an outstanding request. Keep `LAB_WORK_DIR` stable across restart; changing it can
  hide recovery evidence. Lock checks alone cannot fence a request already sent to Docker.
- Only one website may use a database. The website holds `app.db.lock` (`fixture.db.lock` in
  fixture mode) next to the database while it runs, and a second one refuses to start, on any
  port, without touching anything; a lock left by a crashed website is taken over. A version from
  before this lock does not hold it. Stop all old website and maintenance processes before you
  start a new version, as described under "Database upgrade for withdrawn verification". A port
  conflict is not an upgrade guard: the new website opens and upgrades the database before it
  attempts to bind the port. If an old one still has the port, the new one then gives up without
  ending an answer or a review; the old one works on until it is stopped, what it still stores is
  kept and shown, and it cannot be started on that database again. On another port both run, and
  the new one leaves an answer that an agent is giving to the old one alone.
- Live mode needs `ALLOWED_GITHUB_LOGINS`: the invite list, or `*` to let any GitHub account
  sign in. Read [docs/testers.md](docs/testers.md) before inviting people.
- A live database belongs to one GitHub instance. The first live start records
  `GITHUB_API_BASE_URL` in it, and the website refuses to start if the setting later names
  another instance, because GitHub account ids are only unique within one instance. Moving to
  another instance needs a new `DATA_DIR`. A database from a version before this check has no
  instance on record, so nothing says whose its accounts are: everybody signs in once more, and
  an account is only given to someone with the same id and the same login. Whoever has changed
  their login since is refused until the operator, who knows that the site never used another
  instance, confirms all accounts with `node --env-file=.env src/github/confirm-instance.ts`. The
  same command corrects a wrong address on record while nobody has signed in with it. Stop the
  website first and start it again afterwards: the command does nothing while one is running, and
  a website that finds the record corrected under it uses no session and no token any more.

### Environment variables

Every value in `.env.example` is a placeholder.

| Variable | Used by | Meaning |
|---|---|---|
| `APP_MODE` | website | `fixture` (default) or `live` |
| `HOST`, `PORT` | website | Listen address. Defaults `127.0.0.1`, `3000` |
| `PUBLIC_BASE_URL` | website | Public origin of the site |
| `DATA_DIR` | both | Database, job records, snapshots. Default `./data` |
| `SNAPSHOT_DIR` | both | Where snapshots are written and read. Default inside `DATA_DIR`; must be outside it with `SNAPSHOT_SHARED_GROUP=true` |
| `SNAPSHOT_SHARED_GROUP` | website | `true` makes snapshots readable by the directory's group (directory `2750`, archives `0640`) for a worker under another account; see Live mode step 5. Default `false`: private to the website's account |
| `SESSION_SECRET` | website | At least 32 characters. Required in live mode |
| `SESSION_TTL_SECONDS` | website | Session lifetime |
| `TOKEN_ENCRYPTION_KEY` | website | 32 random bytes, base64. Encrypts GitHub tokens at rest. Required in live mode |
| `GITHUB_APP_SLUG`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | website | The GitHub App. Required in live mode |
| `GITHUB_API_BASE_URL`, `GITHUB_WEB_BASE_URL` | website | Only for GitHub Enterprise. Must be `https://`; plain `http://` is only accepted for a loopback address. The API address cannot change once a live database has used it |
| `ALLOWED_GITHUB_LOGINS` | website | Invite list: comma-separated GitHub user names. Only these accounts can sign in, and the sessions of an account that is off the list are refused. `*` on its own lets any GitHub account sign in. Required in live mode: an empty list is refused, it never means everyone |
| `APPROVED_REPOS` | website | Comma-separated `owner/name` list. Only these can be reviewed. `*` on its own means any repository the GitHub App is installed on and the signed-in account can read; it needs `ALLOWED_GITHUB_LOGINS` to be a list of names. When the site starts, a listed name is bound to the repository id of the oldest existing project with that name, or, if there is none, on first sight to the repository it is seen with. (A version before these bindings may already have replaced the name of a project whose repository was renamed; such a name is bound to the next repository seen with it.) If the name later belongs to a different repository, that one is refused until you run `node --env-file=.env src/github/forget-approval.ts owner/name` |
| `MAX_SNAPSHOT_BYTES` | website | Largest snapshot download accepted |
| `LAB_URL` | website | Base URL of the lab worker. Required in live mode |
| `LAB_SHARED_SECRET` | both | At least 32 characters. Both the live website and the worker refuse to start with a shorter one. Not needed in fixture mode |
| `LAB_REQUEST_TIMEOUT_MS`, `LAB_POLL_INTERVAL_MS` | website | Talking to the lab |
| `MAX_ACTIVE_REVIEWS_PER_USER` | website | How many reviews one user may have waiting or running at a time, over all of their projects, from 1 to 100. Default 3. The lab runs one review at a time for the whole site, so this is also what one user can put before everybody else |
| `LAB_HOST`, `LAB_PORT`, `LAB_WORKER_ID` | worker | Listen address and name |
| `LAB_JOBS_DIR`, `LAB_WORK_DIR` | worker | Job records and scratch space |
| `LAB_MAX_ATTEMPTS` | worker | How often a job may be started in all, when the worker keeps being stopped in the middle of it. Default 2 |
| `LAB_JOB_TIMEOUT_MS` | worker | Time limit of a whole job, shared by its checks. Default 900,000 (15 minutes). Much less than that leaves slow models or apps without a verdict |
| `LAB_INSTALL_DEPENDENCIES` | worker | Whether apps with dependencies are started, with packages the worker downloads from the npm registry. Default `true`; see "Apps with dependencies" |
| `LAB_DOCKER_BIN`, `LAB_RUNTIME_IMAGE` | worker | Docker command and the image apps run in, which needs `node` and `sh` |
| `LAB_APP_MEMORY`, `LAB_APP_CPUS`, `LAB_APP_PIDS`, `LAB_APP_STARTUP_TIMEOUT_MS` | worker | Limits for the app under test |
| `MODEL_BASE_URL`, `MODEL_API_KEY`, `MODEL_NAME` | both | Optional local model, OpenAI-compatible, ending in `/v1` |
| `TRAFFIC_MODELS` | both | Comma-separated names of up to 6 models on the `MODEL_BASE_URL` server that write the input for the input-logging check. Set it on the worker in live mode and on the website in fixture mode. Empty means that check is skipped |
| `MODEL_CONTEXT_TOKENS` | both | Context window to budget prompts against. Default 1,048,576 |
| `MODEL_MAX_OUTPUT_TOKENS` | both | Most tokens one reply may have: a whole number from 256 to 4,000,000, or `unlimited`. Unset means no limit, so a reply ends when the model stops, the context window fills or the request times out. With no limit, prompts leave a quarter of the context window free for the reply, at most 65,536 tokens |
| `MODEL_TIMEOUT_MS` | both | Longest one request to the model may take, and the only limit on it: a reply that is slow to start is waited for until then. Default 600,000 (10 minutes) |
| `HERMES_BASE_URL` | website | Address of the Hermes gateway, without `/v1`. Setting it turns project agents and personal agents on (live mode only) |
| `HERMES_API_KEY` | website | The gateway's `API_SERVER_KEY` |
| `HERMES_AGENT_KEY_SECRET` | website, agent manager | Instead of `HERMES_API_KEY`. Required with `AGENT_ISOLATION=containers`, where every user's container gets a key derived from it. With profiles it is for Hermes versions with one key per agent, which has not been run for real. At least 32 characters |
| `AGENT_MANAGER_URL` | website | Base URL of the agent manager. Required with `HERMES_BASE_URL` |
| `AGENT_MANAGER_SECRET` | website, agent manager | At least 32 characters |
| `AGENT_MANAGER_TIMEOUT_MS` | website | How long creating an agent may take. Default 150,000 |
| `AGENT_MANAGER_HOST`, `AGENT_MANAGER_PORT` | agent manager | Listen address. Defaults `127.0.0.1`, `3200` |
| `HERMES_BIN`, `HERMES_HOME` | agent manager | The `hermes` command and the Hermes home the gateway runs from |
| `HERMES_TEMPLATE_PROFILE` | agent manager | Profile every agent is copied from. Default `bugfinder-template` |
| `HERMES_CREATE_TIMEOUT_MS` | agent manager | Time limit for creating one agent home |
| `AGENT_ISOLATION` | website, agent manager | How users' agents are kept apart: `profiles` (default: Hermes profiles under one account) or `containers` (one Docker container per user). The same value on both. See [deploy/hermes](deploy/hermes/README.md#one-container-per-user) |
| `AGENT_DATA_DIR` | agent manager | With containers: the folder every user's agent storage is under. Required, must exist, never created by the manager |
| `AGENT_INSTANCE` | agent manager | With containers: names what this install makes in Docker. Default `bugfinder`. Every further install on the same Docker needs a name of its own: at most 31 lowercase letters, digits and dashes |
| `AGENT_STORAGE_CAP_MB` | agent manager | With containers: most storage one user's agents may hold, checked when their container starts. Default 3,072 |
| `AGENT_IDLE_MS`, `AGENT_MAX_RUNNING` | agent manager | With containers: a container nobody asked anything for this long is stopped (default 600,000), and how many may run at once (default 3) |
| `AGENT_MEMORY_MB`, `AGENT_CPUS`, `AGENT_PIDS_LIMIT` | agent manager | With containers: limits of one user's container. Defaults 400, 1, 256 |
| `AGENT_IMAGE`, `AGENT_DOOR_IMAGE`, `DOCKER_BIN` | agent manager | With containers: the two images and the Docker command. Defaults `bugfinder-agent:0.19.0`, `bugfinder-door:1`, `docker` |
| `AGENT_DOOR_PORT`, `AGENT_START_TIMEOUT_MS` | agent manager | With containers: loopback port the agent door is published on (default 8643; the website's `HERMES_BASE_URL` points there), and how long a container may take to start (default 60,000) |

"Both" means the website and the lab worker.

## Security notes

- Every read and write is scoped to the signed-in user on the server. Another user's project,
  run, finding, evidence or note behaves exactly like one that does not exist.
- GitHub tokens are encrypted at rest, stay on the website's server and are never sent to the
  browser, the lab or the model. A token is never resent after a redirect.
- A GitHub account that is not on `ALLOWED_GITHUB_LOGINS` is turned away at sign-in and
  nothing about it is stored. Unless the list is `*`, an account taken off it is signed out on
  its next request.
- GitHub client secrets and tokens are only sent over `https://` (or to a loopback address).
- State-changing requests need a per-session CSRF token. Sessions are `HttpOnly` cookies.
- The app under test runs in a container with no outside network, a read-only file system apart
  from `/tmp` and its own folder (a copy in memory, see "What an app may write"), dropped capabilities, and memory, CPU and process limits. Its network is an internal Docker
  bridge created with gateway mode `isolated`, which gives the bridge no address on the Docker
  host, so the app can reach the probe container and nothing else: not the Internet and not
  services listening on the lab machine. This needs Docker Engine 28.0 or later; on an older
  engine the worker refuses checks that start the app. Container logs use Docker's `local`
  driver with a size limit (at most 64 MB per container, removed with it). Repository content
  and model output are treated as data and are escaped wherever they are shown.
- The packages of an app are chosen by its repository, so the worker treats them as it treats the
  repository: it runs nothing of them outside the app's container. The worker itself, which can
  use Docker, does the downloading and unpacking. The repository can only choose which files
  of the npm registry it asks for, never another address.
- Evidence is redacted before it is stored, and each record says what was removed. App output
  (a startup log tail, logged lines) and source lines kept by a check go through one shared
  redactor (`src/lab/redact.ts`) that removes values after secret-like names, credentials in
  URLs, passwords given to well-known commands (`mysql -p...`, `curl -u user:...`, `docker login`),
  authorization values, cookie values, tokens in known formats, long token-like strings
  and email addresses. A line cited by the cookie rules keeps only the shape of the call: names in
  the code, the cookie's name, its options and attributes. A line cited by the model review loses
  every quoted text that is not a name, a route, a plain address, a version or a fixed word. In
  files that are not code (a README, settings, shell scripts, CSV files), in comments and in the
  text of a page it also loses words without quotes that mix letters with digits or symbols as a
  password does; now and then that is a harmless word, such as a short commit id. The model's text
  about the line loses the same values. Of an app that did not start, only the lines
  that read as an error are kept. A kept line of output is not searched for what looks private:
  it holds only what is on a list of what may stay, which is a fixed set of ordinary words, error
  codes, places in the app's own files and in Node, names of settings, loopback addresses, times,
  versions, the names JavaScript itself reports, and the words the lab submitted. The address that
  an app redirects a post to is cut down in the same way inside the app's own container, and only
  the rest reaches the lab. A private value that is itself one of the listed words still stays, and
  results stored by an earlier version keep the lines and addresses they have. For lines of source
  this is pattern based, except for the cookie rules: a secret in an unusual shape can still get
  through (without quotes, an ordinary word, only digits, or a phrase of plain words), so checks
  prefer a file and line or a count to raw text.
- A project agent or personal agent is named by the website from ids it has already
  authorized, never from anything a user sent. The agent manager can only create a home with such a name from the
  operator's template; neither the browser nor an agent can choose a path, a command, a
  template or a tool. Before every question the website checks that the agent host keeps
  agents apart and that Hermes reports no tool but memory for the agent, and it deletes the
  agent's copy of the conversation afterwards. Agent answers go through the same citation
  check as the bare model's. The gateway key gives access to Hermes on the agent host, so it
  belongs on the website's server only.

## Known limits

- The assistant and the personal agent show an answer that cites records without the "not checked"
  note only when every sentence of it was read and is supported by the records it cites. Only
  short, plain statements can be read ("The cookie check failed in [run]."), so many true
  answers get the note too.
- An input-logging finding omitted from both compared runs may also be omitted from their
  comparison when its discovery and an earlier run share a timestamp. It remains visible
  in the project's findings; the comparison does not assume an order it cannot establish.
- The source rule check is a heuristic. It reads one line at a time with a small look-around,
  so it can miss cookies built in unusual ways, and in code written without semicolons a
  nearby statement that mentions `HttpOnly` can suppress a flag. It says so in every result.
- A source finding is only shown as no longer flagged when the review read its file in full. A
  symbolic link to a directory or out of the repository, and files that `.gitattributes` keeps out of
  GitHub's archives (`export-ignore`), can hide any file, so in a repository with them source
  findings stay open unless the pattern names one source file. Before a review closes a source
  finding because it did not flag it, the website also asks GitHub whether the archive may have
  been made without the file. While GitHub cannot say, the finding stays open.
- A finding of the model source review also stays open when the model just does not mention it: the
  same model leaves out on one run what it named on another. It is only shown as no longer flagged
  when the flagged line is gone from the source, or when the model, asked about that line, points to
  code in the source that takes care of it. That answer is the model's word and not a proof. A
  flagged line that is only reworded or reformatted counts as gone, and so does one that was moved to
  a file that the review does not read. One review asks the model about at most 40 findings, in
  another order each time. A known problem that the model describes in other words without saying
  which one it means can show up as a second finding. Findings that an earlier version closed because
  the model did not mention them ask for a new review.
- At most 60 questions about commits and files go to GitHub each time a review is recorded. What
  is left, or was not answered, is asked again later, so a finding can stay open for some minutes
  (up to a day after repeated failures) although a newer commit passed.
- Each review has a snapshot archive of its own, which the website removes when the review ends, or
  at its next start after a crash. Archives from earlier versions and unfinished downloads
  (`.download-*.part`) stay in `SNAPSHOT_DIR`: another website may be using them. Delete them by
  hand while no website that uses the directory has a review waiting or running.
- Only one application stack is supported by the assertion checks. An app must start with
  `node server.js`: a start script, a build step or another entry file is not used.
- The session-cookie check gives a verdict only when the page the sign-in leads to (its
  redirect target, else `/`) accepts the request with the sign-in's cookies and turns it away
  without them. An app that signs in without such a page gets no verdict, and neither does one
  that locks the account, or refuses further sign-ins, after a single wrong password.
- The input-logging check reads only what the app prints to stdout and stderr, at most 256 KB.
  Log files written to disk, logs sent to other services and stored data are not examined, and
  an app that prints more than that ends with no verdict unless an entry was already found.
- The input-logging check cannot detect an app that logs a hash, an encryption or another
  encoding (base64, for example) of what users type, or only a piece of it that holds neither
  marker and is shorter than 24 characters. Such an app passes: a pass says that the markers were
  not in the captured output, not that user content is never logged.
- The input-logging check gives no verdict for an app with a declared sign-in and a public
  landing page whose first declared route takes posts from anyone, refuses the lab's short fixed
  text, or sends a stranger to a page other than the declared sign-in path with the same kind of
  redirect a signed-in post gets. A route that always redirects to the sign-in path (a sign-up
  form, for example) counts as not accepted. Without a declared sign-in nothing is confirmed: a
  post that is answered with a success or a redirect counts as processed.
- The input-logging check passes an app only when the app finished on its own: after the last
  response the lab makes it stop listening and gives it ten seconds to complete whatever it
  still has scheduled. An app that has not finished by then (one with a repeating timer or a
  batch flushed every minute, for example), crashes or calls `process.exit()` might have had
  more to print, so it gets no verdict unless an entry was already found. The same goes for an
  app that ends with something left behind: a worker thread or child process still alive, an
  open socket, file watcher or message port, a handler for a stop signal such as `SIGTERM`, a
  native library loaded while it ran, or work scheduled from `beforeExit`. What still cannot
  be seen, so the app passes: entries held in memory with nothing scheduled to print them (a
  batch printed only when it is full, for example), or printed only when memory is garbage
  collected, and a shared-memory wait (`Atomics.waitAsync`) made in a separate `vm` context.
- Hermes agents: agent homes are never cleaned up, and a change to the template does not reach
  existing agents. Project agents have only been run with a stand-in model, and personal agents
  have answered only a first few questions on a real Hermes. The lines that questions wait in
  are kept in the website's memory: a restart ends them, and the questions must be asked again. More in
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
src/personal-agent/  the personal agent section: one agent per user, all projects
src/chats/       separate chats: titles, which chat a question joins
src/hermes/      Hermes agents: naming, Hermes client, agent manager
src/stats/       the Stats page: one source per card, the token ledger of answers
deploy/hermes/   template and set-up notes for the agent host
src/web/         pages, JSON API
fixtures/        demo repositories and fixture users
lab-probe/       the probe that signs in and submits input next to the app under test
tests/           one directory per part
```
