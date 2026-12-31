# Collide hackathon readiness

Updated December 30, 2026. The hackathon date has not been confirmed, so this is a sequence of dependencies, not a calendar promise. Results apply only to the revisions and worktree states described; they do not establish the state of any later remote tip.

## Timeline: what has been demonstrated

| Date | Milestone | Scope and limits |
| --- | --- | --- |
| Dec 19–20 | Core lab, review lifecycle, GitHub adapter, model client, website and input-logging check built. | Early demonstrations used fixture apps and stand-in writers; they were not a live GitHub-to-real-model run. Input logging is in commit `ed533406bd9b9dd040cb887b7b62ef9db070680e`. |
| Dec 21–22 | Evidence rules, model preflight and historical verification repair developed and integrated with teammate work. | The changes addressed whether stored evidence can support a verified-fix claim. Older local integration results do not by themselves prove the current remote branch is repaired. |
| Dec 23 | Local HTTP journey exercised a vulnerable app, broken revision and fixed revision, opening and resolving findings. | The website listener was real, but GitHub, model and lab components were simulated; a reported full local run passed 3,063 tests with 50 skipped. |
| Dec 24–25 | Docker lab exercised the demo on the Linux host; model connectivity was checked separately. | The Docker run used stand-in writers. The Qwen preflight proved a synthetic response, not complete product behavior or production performance. |
| Dec 25 | Combined Docker, Qwen and production finding lifecycle on Linux: vulnerable → broken → fixed. | The synthetic repository and fixture ancestry were not live GitHub. The test passed with 24 model calls; the full local Node 22 suite passed 4,270 tests with 64 skipped, and typecheck passed. Test-owned Docker cleanup was confirmed. |

## Where the work sits

The isolated `test/real-model-docker` worktree started at `ff73ed114c3ebeb018cd4ff1df70741b38d9a8e5`. Its Unicode, Docker safety and test-harness changes were integrated locally onto `fca6fbc` and remained uncommitted. The preceding validation reported 4,554 Node 22 tests passing and an isolated Linux VM real-Docker/real-Qwen fixture run passing 2/2; that synthetic repository was not live GitHub.

On December 30 those local edits were integrated, uncommitted, into a separate worktree at teammate base `e815de3`. The upstream probe/schema, audit and finding reconciliation, job-store sidecars and `earlier_findings` changes remain in that base. On the integrated tree, Node 22.24.0 typecheck passed; the full suite passed 4,717 tests with 67 skipped (268 test files passed, 6 skipped), and the targeted lab, cancellation, compatibility, audit, finding and HTTP fixture selection passed 336 tests across 13 files. In a dedicated Linux VM, the guarded real-Docker and real-model fixture journey passed both tests using 24 model calls; no containers, test networks or test scratch roots remained afterward. The HTTP journey uses a loopback model double, and the real-Docker journey uses synthetic repository metadata and ancestry; neither establishes live GitHub authorization or production deployment.

## Dependency-ordered path to a live demo

1. **Safety and integration:** preserve the local integrated worktree and its test record, review any newer teammate main before publication, and repeat isolated Docker validation after relevant changes. Treat uncertain creation as unknown, not proof that cleanup is complete.
2. **Reproducible demo setup:** verify Linux Node's actual TypeScript support, SQLite, worker and Docker access, image availability, snapshot handoff and Mac Studio model reachability. Restrict the model endpoint to authorized clients.
3. **Authorized live GitHub journey:** using a controlled repository and disposable data, install/configure the GitHub App and test a leaking commit, an error/no-verdict commit and a proven descendant fix through actual GitHub, Docker and the model. Verify evidence, redaction, finding history, ancestry and owner-scoped cleanup.
4. **Browser rehearsal:** run the journey through the UI, show error and skipped states honestly, and rehearse a backup path. A fixture-only demonstration must be labeled as such.

Durable deployment, support for a wider variety of student apps, and optional Hermes features need separate validation. Current dependency support has restrictions; it is not evidence that arbitrary applications can run. Previous connectivity and test results do not establish that either machine is available now.

## Method changes

- Measure the complete user-visible path before calling a milestone finished; label fixture, fake, real and missing components for each test.
- Resolve ownership, failure and cleanup boundaries before executing shared-host tests; preserve evidence on uncertainty rather than assuming a timeout proves safety.
- Compare against the actual teammate branch before integration, keep changes isolated, and report what remains uncommitted or unverified.
- Prioritize the next demo-blocking dependency rather than broadening scope or treating the number of passing tests as product readiness.
