# Collide product context

## Purpose
Help people understand what approved checks observed on a specific repository commit, inspect the evidence, and see whether a later commit actually resolved a finding.

## Audience and task
Student builders and hackathon judges need to navigate projects, reviews, findings and comparisons. Builders need to choose a repository and commit, start a review, understand findings, and check a fix. Judges need a truthful, legible story of what was observed and what changed. The site is primarily an operational dashboard, with comparison and inspection as supporting tasks.

## Product truth
- Results are scoped to the checks and commits actually run. Unsupported, skipped, incomplete and error states are not passes.
- A finding is verified fixed only when the product's existing evidence and ancestry rules support that result. Source-review suspicions remain distinct from observed violations.
- Fixture-mode content is synthetic and must stay clearly labeled. Evidence, redaction, access states, current forms and navigation remain functional.

## Approved direction
Change Trace: a light evidence-first workspace with a deep charcoal navigation rail, slate-blue details, and restrained status colors. Make the path from commit to observation to a later check visually clear without inventing a fix or timeline. Expose evidence through clear, accessible detail controls. Preserve desktop and mobile usability.

## Constraints
Use the existing server-rendered TypeScript, semantic HTML and CSS. Preserve routes, authorization, CSRF, backend behavior and current data. Avoid dependency on third-party fonts or JavaScript for basic navigation. Prioritize clear labels, keyboard access, mobile readability, and trustworthy status words over decorative effects.
