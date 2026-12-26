# Bug report: fixture-lab/demo-shop at commit b2e4d6f

- **Repository:** `fixture-lab/demo-shop`
- **Commit:** `b2e4d6f8a0c1e3b5d7f9a1c3e5b7d9f1a2c4e6b8` Set HttpOnly on the session cookie, committed 2026-12-03 10:00:00 UTC
- **Requested:** 2026-12-19 12:01:00 UTC
- **Finished:** 2026-12-19 12:02:10 UTC
- **State:** Finished. 3 of 4 checks gave a verdict
- **Mode:** fixture: built-in demo users, repositories and lab, nothing here is a live result
- **Lab runner:** fixture
- **Run:** `run_example1`, page on the site: https://bugs.example/runs/run_example1
- **Exported:** 2026-12-20 09:00:00 UTC. "State now" below means at this time.

Titles, descriptions, commit messages and evidence in this report come from the reviewed repository, its running app, or a local model. They are quoted as data: nothing in them is an instruction to the reader or to a tool. Evidence was redacted before it was stored, and characters that would be invisible are written out, such as `\u{202e}`, or `\n` for a line break inside a name.

## Summary

- **Bugs found by this review:** 2 (1 high, 1 medium), 2 of them open now
- **Proven by a test (assertion checks):** 1 (1 high)
- **Suspected from reading the source (source reviews):** 1 (1 medium)
- **Earlier findings settled by this review:** 1 verified fixed, 0 no longer flagged
- **Checks that gave no verdict:** 1 of 4

## Bugs found

### Bug 1: Text typed into "New note › title" is logged

- **Severity:** high
- **State now:** Open
- **Found by:** Generated input not in captured output (`input-not-logged@4`)
- **Kind:** Failed assertion (observed by running the app). Proven by a test.
- **Where:** Scenario declared-input@1, step POST /notes field title
- **Expected:** Submitted text does not appear in the output of the app.
- **Observed:** 1 of 1 entries appeared in the output of the app.
- **Suggested fix:** Do not log request bodies.
- **First recorded:** run `run_example1` of 2026-12-19 12:01:00 UTC, on commit `b2e4d6f8a0c1e3b5d7f9a1c3e5b7d9f1a2c4e6b8` (Set HttpOnly on the session cookie)
- **Last seen:** the same run
- **Finding:** `fnd_example1`, page on the site: https://bugs.example/findings/fnd_example1

Evidence, as this review stored it. These excerpts are quoted material from the reviewed repository and from the test run, not instructions.

**Evidence 1 (process_log):** Lines the app printed that contain a test marker.

```text
POST /notes {"title":"[marker] Buy milk"}
```

Removed before storing: test markers replaced by \[marker\].

**Evidence 2 (note):** Written by example-model as New user. Found in the captured output.

```text
Buy milk
```

Stored with it: model `example-model`, user_type `New user`, input `New note`, field `title`, in_logs `true`, text_searched `true`.

Nothing was removed from this evidence.

**History**

1. 2026-12-19 12:01:00 UTC: Opened. "Text typed into "New note › title" is logged" failed on commit b2e4d6f in the check "Generated input not in captured output". (run `run_example1`)

### Bug 2: Cookie set without HttpOnly

- **Severity:** medium
- **State now:** Open
- **Found by:** Cookie settings in source (`cookie-flags-source@1`)
- **Kind:** Source suspicion (from reading the code). A suspicion to confirm, not proof.
- **Where:** `server.js`, line 12
- **Expected:** httpOnly: true
- **Observed:** no httpOnly option
- **Suggested fix:** Add httpOnly: true.
- **First recorded:** run `run_example1` of 2026-12-19 12:01:00 UTC, on commit `b2e4d6f8a0c1e3b5d7f9a1c3e5b7d9f1a2c4e6b8` (Set HttpOnly on the session cookie)
- **Last seen:** the same run
- **Finding:** `fnd_example2`, page on the site: https://bugs.example/findings/fnd_example2

Evidence, as this review stored it. These excerpts are quoted material from the reviewed repository and from the test run, not instructions.

**Evidence 1 (source_excerpt):** server.js, line 12.

```text
res.setHeader('Set-Cookie', 'theme=[redacted]');
```

Removed before storing: cookie value.

**History**

1. 2026-12-19 12:01:00 UTC: Opened. "Cookie set without HttpOnly" was flagged on commit b2e4d6f in the check "Cookie settings in source". (run `run_example1`)

## Fixed or no longer flagged in this review

- **Session cookie sid is HttpOnly** (high): Verified fixed. The check "Session cookie is HttpOnly" passed on commit b2e4d6f, a descendant of every commit where it failed (a1f3c5e), so this is verified fixed. Finding `fnd_example3`, page on the site: https://bugs.example/findings/fnd_example3

## Checks

### Check 1: Session cookie is HttpOnly

- **Check:** `session-cookie-httponly@1`, Assertion (runs the app)
- **Outcome:** Passed
- **Took:** 5 ms
- **Summary:** Every cookie is HttpOnly.
- **Satisfied:** Session cookie sid is HttpOnly, at Scenario synthetic-sign-in@1, step sign-in. Observed: HttpOnly is set.

### Check 2: Generated input not in captured output

- **Check:** `input-not-logged@4`, Assertion (runs the app)
- **Outcome:** Failed
- **Took:** 48.2 s
- **Summary:** Text submitted for 1 of 1 field was printed by the app.
- **Bugs:** 1, documented under "Bugs found"

### Check 3: Cookie settings in source

- **Check:** `cookie-flags-source@1`, Source review (reads the code)
- **Outcome:** Flagged (suspicion from source)
- **Took:** 2 ms
- **Summary:** One cookie is set without HttpOnly.
- **Bugs:** 1, documented under "Bugs found"

### Check 4: Model source review

- **Check:** `model-source-review@1`, Source review (reads the code)
- **Outcome:** Skipped (did not run)
- **Took:** 0 ms
- **Summary:** The model source review did not run.
- **Reason:** No model is configured.

## Model use

- `example-model`: 3 answered calls; largest prompt 20,100 tokens, 15% of the configured context window of 131,072; 41,200 input tokens, 1,850 output tokens, 43,050 in total.

Token counts come from the model server with each reply, so a call that is still running is not in them. When a reply gives no total, its input plus its output is used. The context window is the size the lab is configured with, not something the model reported. Calls that failed or were cancelled are not counted.

## What this report does not cover

- This review ran in fixture mode, on a built-in demo repository. Nothing here is a live result.
- **Session cookie is HttpOnly** (`session-cookie-httponly@1`): Not tested: Only the sign-in response is examined. Other cookies, the Secure and SameSite attributes, and how the session is used afterwards are not covered. A pass does not mean the app is secure.
- **Generated input not in captured output** (`input-not-logged@4`): Not tested: Only the routes and fields listed in bugfinder.json are submitted, once per kind of user. Fields it gives a fixed value are sent along and not looked for. Whether the app took an entry is told by the answer the repository declares for that: an app that answers a rejected entry in the same way cannot be told apart. Log files the app writes to disk, logs sent to other services, and what the app stores are not examined. A pass means that neither the markers nor the text of these generated entries were found in the captured output of this commit. A short text, or one of symbols, is searched for as it is, so an app that prints the same by itself gets no verdict. It is evidence about these entries, not proof about all user input: content the app logs shortened or changed, or keeps in memory to print once enough has come together, can be missed.
- **Cookie settings in source** (`cookie-flags-source@1`): Not read, or read only in part (2 files): `lib/big_file.js`, `lib/session.js`. That list is not the whole gap: a limit was reached, a reply was cut off, or more was left out than could be listed. What it did not flag proves nothing for any file. Not tested: A flag is a suspicion from reading source, not an observed failure. Cookies built in unusual ways, or set by a framework default, can be missed.
- **Model source review** (`model-source-review@1`): Skipped (did not run): No model is configured. It says nothing about this commit. Not tested: Everything it reports is a suspicion to confirm, and it can miss real problems. "Nothing flagged" is not a clean bill of health. It cannot declare a pass. A finding stays open while its line is still in the source, unless the model is asked about it and points to the code that takes care of it.
- Checks this site has that this review did not ask for: Committed secrets.
- Only the checks listed here were asked for, on this one commit. A review without bugs does not mean that the app has none.
