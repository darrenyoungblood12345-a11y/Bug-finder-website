---
version: alpha
name: Change Trace
description: An evidence-first operational workspace for repository reviews.
colors:
  primary: "#345c57"
  text: "#293330"
  muted: "#56625d"
  background: "#f5f1e9"
  surface: "#fffdf9"
  border: "#d9d0c2"
  control-border: "#687b70"
  rail: "#1d130e"
  pass-bg: "#e1eee5"
  pass-text: "#245b3d"
  fail-bg: "#f8e7e4"
  fail-text: "#85392f"
  flag-bg: "#f8efdc"
  flag-text: "#76531b"
  neutral-bg: "#e9edee"
  neutral-text: "#46565f"
  noverdict-bg: "#edeaf3"
  noverdict-text: "#594b6d"
  active-bg: "#e3edf2"
  active-text: "#31556b"
typography:
  body:
    fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif'
    fontSize: 15px
    lineHeight: 1.55
  heading:
    fontFamily: 'Georgia, "Times New Roman", serif'
    fontSize: 'clamp(1.75rem, 2.5vw, 2.35rem)'
  code:
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
    fontSize: 0.9em
rounded:
  base: 2px
  pill: 2px
spacing:
  base: 1rem
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.surface}"
    rounded: "{rounded.base}"
  badge-pass:
    backgroundColor: "{colors.pass-bg}"
    textColor: "{colors.pass-text}"
    rounded: "{rounded.pill}"
  badge-fail:
    backgroundColor: "{colors.fail-bg}"
    textColor: "{colors.fail-text}"
    rounded: "{rounded.pill}"
  badge-flagged:
    backgroundColor: "{colors.flag-bg}"
    textColor: "{colors.flag-text}"
    rounded: "{rounded.pill}"
  badge-neutral:
    backgroundColor: "{colors.neutral-bg}"
    textColor: "{colors.neutral-text}"
    rounded: "{rounded.pill}"
  badge-noverdict:
    backgroundColor: "{colors.noverdict-bg}"
    textColor: "{colors.noverdict-text}"
    rounded: "{rounded.pill}"
  badge-active:
    backgroundColor: "{colors.active-bg}"
    textColor: "{colors.active-text}"
    rounded: "{rounded.pill}"
---

## Overview

Change Trace is an evidence ledger with a change map: a light operational dashboard, not a marketing site. Help builders and judges move from a repository and commit to observed checks, findings, evidence and later comparisons. `public/style.css` is the implementation source of truth; its final Change Trace overrides supersede earlier shared defaults. The server-rendered shell is in `src/web/layout.ts`.

## Colors

Use a warm paper background and off-white reading surfaces, with a sandstone cliff forming the desktop navigation edge. Agave green carries links and primary actions; sandstone tones appear in rules and photographs, not as a verdict. Status colors support explicit words: green for pass, red for fail/error, amber for flagged/warning, gray for neutral, violet for no verdict and blue for active. Color never replaces the actual status label. Fixture mode uses a visible amber banner identifying its synthetic content.

## Photography

Roger’s own Arizona photographs supply the visual materials: a locally darkened, background-removed cliff from `IMG_3737.JPG` forms the desktop navigation edge, with a bounded overhang into the gutter. Navigation shading follows the photograph's alpha edge rather than extending as a rectangle into the paper; where the lower source crop has no natural edge within that bound, it is feathered. A wide ridge from `IMG_3729.JPG` forms a separate grounded edge below the project shortcuts, not a background behind their labels. Distinct noninteractive plants follow the section: the agave in `IMG_3717.JPG` for Projects, a low bush in `IMG_3731.JPG` for Personal agent, and an upright agave in `IMG_3749.JPG` for Stats. Pages without a section use no plant. Give the whole silhouette room to fit, and use subtle contact shadows without crossing into content. Mobile navigation uses a separate sandstone crop rather than stretching the vertical cliff. Keep labels as real, high-contrast HTML controls, with visible focus and plain high-contrast/forced-color fallbacks. Photography must not cover evidence or imply a status or result. Exports are local, metadata-stripped, and the originals are not edited.

## Typography

Use the system sans stack for body copy, Georgia for headings, and the system monospace stack for code, commit identifiers and structured evidence, without third-party font dependencies. Body text is 15px at 1.55 line height. Headings use tighter tracking and 1.25 line height; the h1 is `clamp(1.75rem, 2.5vw, 2.35rem)` at 1.14 line height, h2 is 1.22rem and h3 is 1.05rem. Muted copy and compact uppercase labels establish hierarchy without obscuring the content.

## Layout

On wide screens the cliff rail contains the brand, workspace navigation and account controls; the body offsets the interactive rail by 15rem while the artwork extends one additional rem into the gutter. Main content and decorative ground are centered with a 79rem maximum width and fluid horizontal padding of `clamp(1.25rem, 3.5vw, 3.5rem)`. Thin horizontal rules separate sections, with aligned facts and tables carrying the ledger. Comparisons use two equal, shrinkable columns; finding history uses an ordered trace of recorded events and decisions. Personal agent opens on a centered question composer; saved conversations appear in a quiet side rail and open as a reading-and-reply workspace.

At `48rem` and below, the rail becomes a static, wrapping top header; navigation and account controls wrap, comparisons stack, and the chat rail moves above the conversation with a keyboard-accessible past-chats toggle. At `40rem` and below, fact label/value pairs also stack. Long identifiers and evidence wrap; wide tables scroll in their own focusable region rather than widening the page.

## Elevation & Depth

Use thin rules and whitespace instead of raised cards. Photo elements have restrained offset/contact shadows to establish where they sit without obscuring the interface; evidence panels retain a border where it helps distinguish captured material. The sign-in panel retains a bordered surface.

## Shapes

Controls and status badges use a restrained 2px radius; ledger sections and comparison sides are square. The trace uses a thin vertical line and outlined square markers to connect actual recorded entries, not decorative milestones.

## Components

- **Shell:** a skip link targets main content; the labeled main navigation marks the current page with `aria-current`. The fixture banner is a note. Keep account and sign-out controls functional.
- **Ledger sections and facts:** use ruled sections and headings for related work, and definition lists for labeled metadata such as commit, state, expected and observed values. Use notices for information, warnings and errors; the shared notice helper assigns status or alert roles.
- **Tables:** retain table headers and scopes. Wrap wide tables in a labeled, keyboard-focusable `.table-scroll` region. Provide textual empty, unavailable and access states.
- **Actions and forms:** primary buttons are agave green; secondary buttons are light and bordered, with hover, disabled and visible focus states. Use the darker control-border color for interactive boundaries, separate from the lighter decorative rule. Keep native labels, fieldsets, controls and server-side form behavior, including CSRF fields.
- **Personal agent:** make the new-question composer the focal point; keep useful starters and clearly identify record-based or unavailable answers. Existing sessions remain searchable and reachable in the rail, while the conversation and reply composer occupy the main reading area. On phones, the history rail collapses behind its keyboard-accessible toggle.
- **Evidence and comparison:** show expected versus observed, reliability and redaction context. Native `details`/`summary` disclosures expose evidence and captured output; preserve readable wrapping and keyboard access. Align base and head in a ruled comparison map, stating their actual commit relationship and per-check outcomes without implying ancestry when it is unknown.
- **Trace:** use `.trace` as an ordered list of actual dated finding events and user decisions, linked to runs; show the empty state when no history is recorded.

## Do's and Don'ts

- Scope claims to checks and commits actually run. Unsupported, skipped, incomplete, cancelled and error states are not passes; a lack of findings is not proof of safety.
- Call a finding verified fixed only when existing evidence and ancestry rules support it. Keep source-review suspicions distinct from observed violations, and retain warnings about unreliable or historical evidence.
- Never invent evidence, a fix, a timeline, status, or missing results for visual completeness. Keep fixture data clearly labeled and preserve redaction and access states.
- Preserve routes, authorization, CSRF, backend behavior and existing data. Use semantic HTML and CSS; basic navigation must not depend on JavaScript. Maintain visible keyboard focus, meaningful labels and responsive readability.
