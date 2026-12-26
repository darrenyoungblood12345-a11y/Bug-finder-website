# Running a small test with real people

This is for the operator of a live-mode site who wants a handful of invited people to try it.

## Before you invite anyone

- Run in live mode behind an `https://` address and set `PUBLIC_BASE_URL` to it. The GitHub
  App's callback URL must be `<PUBLIC_BASE_URL>/auth/github/callback`.
- Set `ALLOWED_GITHUB_LOGINS` to the GitHub user names of your testers. Live mode does not
  start without it. Letting anyone with a GitHub account sign in is a separate choice:
  `ALLOWED_GITHUB_LOGINS=*`. An empty list never means everyone.
- Set `APPROVED_REPOS` to the repositories that may be reviewed. A tester can only review a
  repository that is on this list, that the GitHub App is installed on, and that their own
  GitHub account can read. `APPROVED_REPOS=*` drops the list: every repository the app is
  installed on and the tester can read may be reviewed. It is only accepted together with an
  invite list of names (not `*`), because the lab then runs code from repositories you have
  not looked at.
- Sign in yourself and run one review end to end.
- With a second GitHub account, confirm that it cannot see the first account's projects.

Changing either list needs a restart of the website.

## What to tell testers

- They sign in with GitHub. The site asks GitHub for read access to code and metadata only,
  through the GitHub App, and only on repositories the app is installed on.
- A review downloads one commit of the repository to the operator's machines. The code is
  read by rule-based checks and, when a local model is configured, by that model. It is not
  sent to any outside service by this software.
- The checks that actually run an app only support one stack today: a `server.js` at the
  repository root, with any npm dependencies locked in a committed `package-lock.json`. Other
  repositories get source reviews only, and the report says so. To run an app with
  dependencies, the lab downloads the packages named there from the npm registry, which can
  see their names.
- Only an assertion (a check that ran the app) can pass or fail. A source review can only
  flag something for a person to look at, and the model's flags can be wrong.
- The assistant on a project explains that project's results from the stored records. The
  "Personal agent" page does the same for all of the tester's projects together. Neither can
  change a result.
- Each tester has their own conversation on the "Personal agent" page. The website shows it to
  no other tester, but it is stored in the site's database, which the operator can read.

## What to expect as the operator

- Reviews queue. One model server answers one request at a time, and the lab runs a bounded
  number of jobs.
- Reports accumulate in `DATA_DIR`. A snapshot is removed when its review ends; those from earlier
  versions stay.
- To remove a tester, take their name off `ALLOWED_GITHUB_LOGINS` and restart. Their sessions
  are refused from their next request on, for as long as the name is off the list. Reviews
  they already started still finish, and their projects and reports stay in the database.
- To remove the last tester, stop the website, or leave your own name on the list. The site
  will not start with an empty list; it never falls back to letting everyone in.
- The list holds GitHub user names, not account ids. A tester who renames their account must
  be listed again under the new name, and a name that a tester gives up should come off the
  list, because GitHub lets someone else take it.
- An account that is turned away has still completed GitHub's authorization screen for the
  app. Nothing about it is stored here.
