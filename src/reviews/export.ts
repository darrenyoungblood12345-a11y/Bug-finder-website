/**
 * A whole report as one block of Markdown, to take out of the site. `collect…` reads the stored
 * records of one owner; `…Markdown` turns them into text and does nothing else, so the same
 * records always give the same text. Nothing here is stronger than the pages: outcomes,
 * states and events use the site's own words, and what was not checked is part of the report.
 */
import { CHECK_CATALOG, catalogTitle, findCatalogEntry } from '../checks/catalog.ts';
import type { Store } from '../core/ports.ts';
import type {
  CheckRef,
  CheckResultWithObservations,
  EvidenceRecord,
  FindingEvent,
  FindingKind,
  FindingStatus,
  FindingWithEvents,
  JsonValue,
  Location,
  ModelUsage,
  ObservationWithEvidence,
  Project,
  Run,
  RunReport,
  Severity,
} from '../core/types.ts';
import { checkRefKey } from '../lab/contract.ts';
import {
  CHECK_KIND_LABELS,
  FINDING_EVENT_LABELS,
  FINDING_KIND_LABELS,
  FINDING_STATUS_LABELS,
  INCOMPLETE_LABEL,
  NO_RESULT_LABEL,
  OUTCOME_LABELS,
  RUN_STATE_LABELS,
  describeLocation,
  formatDuration,
  formatTime,
  shortSha,
} from '../web/labels.ts';
import { hasVerdict, isProblemObservation, speaksForItem } from './ledger.ts';
import { code, fenced, inline } from './markdown.ts';

// ---------------------------------------------------------------------------------------
// The records an export is built from
// ---------------------------------------------------------------------------------------

/** What an export says about a run it only refers to. */
export type RunRef = Pick<Run, 'id' | 'commitSha' | 'commitSummary' | 'createdAt'>;

export interface RunExport {
  report: RunReport;
  /** The findings this run reported a problem for, or has an event on. */
  findings: FindingWithEvents[];
  /** Runs named by those findings, by id. */
  runs: ReadonlyMap<string, RunRef>;
  /** Findings of the project that are open now and that this run says nothing about. */
  otherOpenFindings: number;
  /** ISO time the records were read. */
  exportedAt: string;
}

export interface ProjectExport {
  project: Project;
  runCount: number;
  latestRun: Run | null;
  /** The newest run whose results are stored, for what the report does not cover. */
  latestFinished: RunReport | null;
  /** Every finding, with the report of the run that saw it last. */
  findings: Array<FindingWithEvents & { lastSeen: RunReport | null }>;
  runs: ReadonlyMap<string, RunRef>;
  exportedAt: string;
}

/** Everything a run's export needs, read in one go. Null when the run is not this user's. */
export function collectRunExport(store: Store, userId: string, runId: string, exportedAt: string): RunExport | null {
  return store.transaction(() => {
    const report = store.getRunReport(userId, runId);
    if (!report) return null;
    const touched = new Set(store.listFindingEventsForRun(userId, runId).map((e) => e.findingId));
    const reported = new Set(problemsOf(report).map(({ result, observation }) => itemKey(result.checkId, observation.key)));
    const all = store.listFindings(userId, report.project.id);
    const own = all.filter((f) => touched.has(f.id) || reported.has(itemKey(f.checkId, f.key)));
    const findings = own.map((f) => store.getFinding(userId, f.id)).filter((f) => f !== null);
    const runs = new Map<string, RunRef>([[report.run.id, report.run]]);
    addRuns(store, userId, findings, runs);
    return { report, findings, runs, otherOpenFindings: all.filter((f) => f.status === 'open' && !own.includes(f)).length, exportedAt };
  });
}

/** Everything a project's export needs, read in one go. Null when the project is not this user's. */
export function collectProjectExport(store: Store, userId: string, projectId: string, exportedAt: string): ProjectExport | null {
  return store.transaction(() => {
    const project = store.getProject(userId, projectId);
    if (!project) return null;
    const runs = new Map<string, RunRef>();
    let latestRun: Run | null = null;
    let finishedId: string | null = null;
    let before: string | undefined;
    do {
      const page = store.listRunsPage(userId, projectId, { limit: 200, before });
      for (const run of page.runs) {
        latestRun ??= run;
        if (finishedId === null && run.state === 'complete') finishedId = run.id;
        runs.set(run.id, run);
      }
      before = page.nextBefore ?? undefined;
    } while (before !== undefined);

    const reports = new Map<string, RunReport | null>();
    const reportOf = (runId: string): RunReport | null => {
      if (!reports.has(runId)) reports.set(runId, store.getRunReport(userId, runId));
      return reports.get(runId) ?? null;
    };
    const findings = store
      .listFindings(userId, projectId)
      .map((f) => store.getFinding(userId, f.id))
      .filter((f) => f !== null)
      .map((f) => ({ ...f, lastSeen: reportOf(f.finding.lastSeenRunId) }));
    return { project, runCount: runs.size, latestRun, latestFinished: finishedId === null ? null : reportOf(finishedId), findings, runs, exportedAt };
  });
}

function addRuns(store: Store, userId: string, findings: FindingWithEvents[], runs: Map<string, RunRef>): void {
  for (const { finding, events } of findings) {
    for (const id of [finding.firstRunId, finding.lastSeenRunId, finding.resolvedRunId, ...events.map((e) => e.runId)]) {
      if (id === null || runs.has(id)) continue;
      const run = store.getRun(userId, id);
      if (run) runs.set(id, run);
    }
  }
}

/** A finding is one item of one check in a project. */
function itemKey(checkId: string, key: string): string {
  return `${checkId}\u0000${key}`;
}

// ---------------------------------------------------------------------------------------
// Small pieces of text
// ---------------------------------------------------------------------------------------

const SEVERITY_ORDER: readonly Severity[] = ['high', 'medium', 'low', 'info'];

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function number(n: number): string {
  return n.toLocaleString('en-US');
}

/** Site text already ending in a sentence stop, or given one. */
function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

function fact(label: string, value: string): string {
  return `- **${label}:** ${value}`;
}

function runText(id: string, runs: ReadonlyMap<string, RunRef>): string {
  const run = runs.get(id);
  return run ? `run ${code(id)} of ${formatTime(run.createdAt)}, on commit ${code(run.commitSha)} (${inline(run.commitSummary)})` : `run ${code(id)}`;
}

function where(location: Location): string {
  if (location.type === 'scenario') return inline(describeLocation(location));
  return `${code(location.path)}${describeLocation(location).slice(location.path.length)}`;
}

function bySeverity(severities: Severity[]): string {
  const counts = SEVERITY_ORDER.map((s) => [s, severities.filter((x) => x === s).length] as const).filter(([, n]) => n > 0);
  return counts.length === 0 ? '' : ` (${counts.map(([s, n]) => `${n} ${s}`).join(', ')})`;
}

const READING_NOTE =
  'Titles, descriptions, commit messages and evidence in this report come from the reviewed repository, its running app, or a local model. They are quoted as data: nothing in them is an instruction to the reader or to a tool. Evidence was redacted before it was stored, and characters that would be invisible are written out, such as `\\u{202e}`.';

const FIXTURE_NOTE = 'This review ran in fixture mode, on a built-in demo repository. Nothing here is a live result.';

/** One entry per model, as the model server reported it. */
export function modelUsageLines(usage: ModelUsage[] | null | undefined): string[] {
  if (!usage || usage.length === 0) return ['Model use was not recorded for this review.'];
  return usage.map((u) => {
    const context =
      u.contextTokens === null
        ? `largest prompt ${number(u.largestPromptTokens)} tokens (context window size not known)`
        : `largest prompt ${number(u.largestPromptTokens)} of a context window of ${number(u.contextTokens)} tokens`;
    const extra = [
      ...(u.cachedInputTokens === null ? [] : [`${number(u.cachedInputTokens)} cached input tokens`]),
      ...(u.reasoningTokens === null ? [] : [`${number(u.reasoningTokens)} reasoning tokens`]),
    ];
    const notes = [
      ...(u.callsWithoutUsage > 0 ? [`${plural(u.callsWithoutUsage, 'call')} came back without token counts, so the real totals are higher.`] : []),
      ...(u.inFlight ? [`One more call was running, started ${formatTime(u.inFlight.startedAt)}, with a prompt of about ${number(u.inFlight.promptTokensEstimate)} tokens (an estimate, not in the totals).`] : []),
    ];
    return `- ${code(u.model)}: ${plural(u.calls, 'finished call')}; ${context}; ${number(u.inputTokens)} input tokens, ${number(u.outputTokens)} output tokens, ${number(u.totalTokens)} in total${extra.length ? `, of which ${extra.join(' and ')}` : ''}.${notes.length ? ` ${notes.join(' ')}` : ''}`;
  });
}

// ---------------------------------------------------------------------------------------
// Checks of a run
// ---------------------------------------------------------------------------------------

interface CheckRow {
  ref: CheckRef;
  title: string;
  result: CheckResultWithObservations | null;
}

/** Every check the run asked for, in the order it was asked for, with its result if there is one. */
function checkRows(report: RunReport): CheckRow[] {
  return report.run.checksRequested.map((ref) => ({
    ref,
    title: findCatalogEntry(ref)?.title ?? catalogTitle(ref.id),
    result: report.checks.find((c) => c.checkId === ref.id && c.checkVersion === ref.version) ?? null,
  }));
}

/** The problems a run observed. A result for a check the run did not ask for is never evidence. */
function problemsOf(report: RunReport): Array<{ result: CheckResultWithObservations; observation: ObservationWithEvidence }> {
  return checkRows(report).flatMap(({ result }) =>
    result && hasVerdict(result) ? result.observations.filter(isProblemObservation).map((observation) => ({ result, observation })) : [],
  );
}

function isActive(run: Run): boolean {
  return run.state === 'queued' || run.state === 'running';
}

function noResultWords(run: Run): string {
  if (isActive(run)) return 'Waiting for the lab';
  return run.state === 'failed' ? NO_RESULT_LABEL : 'No result (the finished run has no result for this check)';
}

function checkSection({ ref, title, result }: CheckRow, index: number, run: Run): string {
  const kind = result?.kind ?? findCatalogEntry(ref)?.kind;
  const lines = [
    fact('Check', `${code(checkRefKey(ref))}, ${kind ? CHECK_KIND_LABELS[kind] : 'kind not known'}`),
    fact('Outcome', result ? OUTCOME_LABELS[result.outcome] : noResultWords(run)),
  ];
  if (result) {
    lines.push(fact('Took', formatDuration(result.durationMs)), fact('Summary', inline(result.summary)));
    if (result.reason) lines.push(fact('Reason', inline(result.reason)));
    const problems = hasVerdict(result) ? result.observations.filter(isProblemObservation).length : 0;
    if (problems > 0) lines.push(fact('Bugs', `${problems}, documented under "Bugs found"`));
    for (const o of result.observations.filter((x) => x.status === 'satisfied')) {
      const weak = speaksForItem(result, o, null) ? '' : ' This version of the check could report an item satisfied without proving it, so this is not counted as evidence.';
      lines.push(fact('Satisfied', `${inline(o.title)}, at ${where(o.location)}. Observed: ${inline(o.observed)}${weak}`));
    }
  }
  return [`### Check ${index + 1}: ${inline(title)}`, '', ...lines].join('\n');
}

// ---------------------------------------------------------------------------------------
// One bug
// ---------------------------------------------------------------------------------------

interface Bug {
  title: string;
  severity: Severity;
  kind: FindingKind;
  status: FindingStatus;
  check: CheckRef;
  /** What the run in `observedIn` stored. Null when the records no longer hold it. */
  observation: ObservationWithEvidence | null;
  /** Null when no finding was recorded for the observation. */
  record: FindingWithEvents | null;
}

const KIND_MEANING: Record<FindingKind, string> = {
  failed_assertion: 'Proven by a test.',
  source_suspicion: 'A suspicion to confirm, not proof.',
};

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Open first, then the most severe, then by title. */
function sortBugs(bugs: Bug[]): Bug[] {
  return [...bugs].sort(
    (a, b) =>
      Number(a.status !== 'open') - Number(b.status !== 'open') ||
      SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) ||
      compareText(a.title, b.title) ||
      compareText(a.check.id, b.check.id) ||
      compareText(a.observation?.key ?? a.record?.finding.key ?? '', b.observation?.key ?? b.record?.finding.key ?? ''),
  );
}

function stateText({ record }: Bug, runs: ReadonlyMap<string, RunRef>): string {
  if (!record) return 'Not recorded: this observation has no finding in the records';
  const { status, resolvedRunId } = record.finding;
  return `${FINDING_STATUS_LABELS[status]}${status !== 'open' && resolvedRunId ? `, by ${runText(resolvedRunId, runs)}` : ''}`;
}

function scalar(value: JsonValue): value is string | number | boolean | null {
  return value === null || typeof value !== 'object';
}

/** The stored fields that are not shown as the excerpt itself. Nothing stored is left out. */
function otherFields(data: Record<string, JsonValue>): string[] {
  const entries = Object.entries(data);
  if (entries.length === 0) return [];
  if (entries.every(([, value]) => scalar(value))) {
    return [`Stored with it: ${entries.map(([key, value]) => `${inline(key)} ${code(String(value))}`).join(', ')}.`];
  }
  return ['Stored with it:', fenced(JSON.stringify(data, null, 2), 'json')];
}

/** How the page words what became of a test entry in the app's output. */
function entryWords(data: Record<string, JsonValue>): string | null {
  if (!('in_logs' in data)) return null;
  if (data.in_logs === true) return 'Found in the captured output.';
  if (data.in_logs === false) return data.text_searched === true ? 'Marker and text not found in the captured output.' : 'Marker not found in the captured output.';
  return 'Not evaluated.';
}

function evidenceText(e: EvidenceRecord, index: number, location: Location): string[] {
  const { text, lines, ...rest } = e.data;
  const words = entryWords(e.data);
  const out = [`**Evidence ${index + 1} (${e.type}):** ${sentence(inline(e.summary))}${words ? ` ${words}` : ''}`];
  if (typeof text === 'string' && lines === undefined) {
    // The place is already stated above when the excerpt repeats it.
    const samePlace = location.type === 'source' && rest.path === location.path && rest.line === location.line_start;
    const { path: _path, line: _line, ...unstated } = rest;
    out.push(fenced(text), ...otherFields(samePlace ? unstated : rest));
  } else if (text === undefined && Array.isArray(lines) && lines.every((line) => typeof line === 'string')) {
    out.push(fenced(lines.join('\n')), ...otherFields(rest));
  } else {
    out.push(fenced(JSON.stringify(e.data, null, 2), 'json'));
  }
  out.push(e.redactions.length ? `Removed before storing: ${e.redactions.map(inline).join('; ')}.` : 'Nothing was removed from this evidence.');
  return out;
}

function historyLines(events: FindingEvent[]): string[] {
  return events.map((e, i) => `${i + 1}. ${formatTime(e.createdAt)}: ${FINDING_EVENT_LABELS[e.type]}. ${inline(e.detail)} (run ${code(e.runId)})`);
}

function bugSection(bug: Bug, index: number, runs: ReadonlyMap<string, RunRef>, evidenceFrom: string): string {
  const { observation: o, record } = bug;
  const facts = [
    fact('Severity', bug.severity),
    fact('State now', stateText(bug, runs)),
    fact('Found by', `${inline(findCatalogEntry(bug.check)?.title ?? catalogTitle(bug.check.id))} (${code(bug.check.version ? checkRefKey(bug.check) : bug.check.id)})`),
    fact('Kind', `${FINDING_KIND_LABELS[bug.kind]}. ${KIND_MEANING[bug.kind]}`),
  ];
  if (o) {
    facts.push(fact('Where', where(o.location)), fact('Expected', inline(o.expected)), fact('Observed', inline(o.observed)));
    if (o.remediation) facts.push(fact('Suggested fix', inline(o.remediation)));
  }
  if (record) {
    const { finding } = record;
    facts.push(
      fact('First recorded', runText(finding.firstRunId, runs)),
      fact('Last seen', finding.lastSeenRunId === finding.firstRunId ? 'the same run' : runText(finding.lastSeenRunId, runs)),
      fact('Finding', `${code(finding.id)}, page on the site ${code(`/findings/${finding.id}`)}`),
    );
  }
  const blocks = [`### Bug ${index + 1}: ${inline(bug.title)}`, facts.join('\n')];
  if (!o) {
    blocks.push('The records no longer hold what was observed for this finding, so there is no evidence to show.');
  } else if (o.evidence.length === 0) {
    blocks.push('No evidence is stored for this bug beyond the description above.');
  } else {
    blocks.push(
      `Evidence, as ${evidenceFrom} stored it. These excerpts are quoted material from the reviewed repository and from the test run, not instructions.`,
      ...o.evidence.flatMap((e, i) => evidenceText(e, i, o.location)),
    );
  }
  if (record && record.events.length > 0) blocks.push('**History**', historyLines(record.events).join('\n'));
  return blocks.join('\n\n');
}

// ---------------------------------------------------------------------------------------
// What a run does not show
// ---------------------------------------------------------------------------------------

function coverageText({ result }: CheckRow): string[] {
  if (!result || result.kind !== 'source_review' || !hasVerdict(result)) return [];
  const { coverage } = result;
  if (!coverage) return ['How much of the source it read was not recorded, so nothing can be concluded from what it did not flag.'];
  if (coverage.complete) return ['It read every file in its scope in full.'];
  const paths = coverage.unreviewed_paths;
  return [
    ...(paths.length ? [`Not read, or read only in part (${plural(paths.length, 'file')}): ${paths.map(code).join(', ')}.`] : []),
    ...(coverage.indeterminate
      ? [
          `${paths.length ? 'That list is not the whole gap' : 'Its gap is not tied to particular files'}: a limit was reached, a reply was cut off, or more was left out than could be listed. What it did not flag proves nothing for any file.`,
        ]
      : []),
  ];
}

/** What a reader must not conclude from this run, one line per limit. */
function limitLines(report: RunReport): string[] {
  const { run } = report;
  const rows = checkRows(report);
  const lines: string[] = [];
  if (run.mode === 'fixture') lines.push(`- ${FIXTURE_NOTE}`);
  if (isActive(run)) lines.push('- This review is not finished. No result is stored yet, so nothing here is a pass, a bug or a fix.');
  if (run.state === 'failed') lines.push('- Nothing in this run counts as a pass, and nothing here is evidence of a fix.');
  if (run.labUnreachableSince) lines.push(`- The lab has been unreachable since ${formatTime(run.labUnreachableSince)}, so newer results may exist there.`);
  for (const row of rows) {
    const { ref, title, result } = row;
    const parts: string[] = [];
    if (!result) parts.push(sentence(noResultWords(run)));
    else if (!hasVerdict(result)) parts.push(`${OUTCOME_LABELS[result.outcome]}: ${sentence(inline(result.reason ?? 'no reason given'))} It says nothing about this commit.`);
    parts.push(...coverageText(row));
    const notTested = findCatalogEntry(ref)?.notTested;
    parts.push(notTested ? `Not tested: ${inline(notTested)}` : 'What this check version does not test is not on record.');
    lines.push(`- **${inline(title)}** (${code(checkRefKey(ref))}): ${parts.join(' ')}`);
  }
  const asked = new Set(run.checksRequested.map((c) => c.id));
  const notAsked = CHECK_CATALOG.filter((c) => !asked.has(c.ref.id));
  if (notAsked.length > 0) lines.push(`- Checks this site has that this review did not ask for: ${notAsked.map((c) => inline(c.title)).join('; ')}.`);
  lines.push('- Only the checks listed here were asked for, on this one commit. A review without bugs does not mean that the app has none.');
  return lines;
}

// ---------------------------------------------------------------------------------------
// The two exports
// ---------------------------------------------------------------------------------------

function commitText(run: Run): string {
  return `${code(run.commitSha)} ${inline(run.commitSummary)}${run.commitCommittedAt ? `, committed ${formatTime(run.commitCommittedAt)}` : ', commit date not recorded'}`;
}

function runState(run: Run): string {
  if (run.state === 'failed') {
    return `${INCOMPLETE_LABEL}. ${run.failure ? `${code(run.failure.code)}: ${inline(run.failure.message)}` : 'No reason was recorded.'}`;
  }
  if (!isActive(run)) return RUN_STATE_LABELS[run.state];
  const progress = run.progress ? ` (${inline(run.progress.phase)}, ${run.progress.checks_done} of ${run.progress.checks_total} checks done)` : '';
  return `${RUN_STATE_LABELS[run.state]}${progress}. This review is not finished: the results of its ${plural(run.checksRequested.length, 'check')} and any change to findings are missing from this report`;
}

const RESOLVING = new Set<FindingEvent['type']>(['verified_fixed', 'no_longer_flagged']);
const NOT_SETTLED = new Set<FindingEvent['type']>(['not_evaluated', 'passed_same_commit', 'passed_unrelated_commit']);

/** The findings this run has an event of these types on, each with its last such event. */
function findingsWith(data: RunExport, types: ReadonlySet<FindingEvent['type']>): Array<{ record: FindingWithEvents; event: FindingEvent }> {
  return data.findings
    .flatMap((record) => {
      const event = record.events.findLast((e) => e.runId === data.report.run.id && types.has(e.type));
      return event ? [{ record, event }] : [];
    })
    .sort((a, b) => compareText(a.record.finding.title, b.record.finding.title) || compareText(a.record.finding.id, b.record.finding.id));
}

function bugsOf(data: RunExport): Bug[] {
  const byItem = new Map(data.findings.map((f) => [itemKey(f.finding.checkId, f.finding.key), f]));
  return sortBugs(
    problemsOf(data.report).map(({ result, observation }) => {
      const record = byItem.get(itemKey(result.checkId, observation.key)) ?? null;
      return {
        title: observation.title,
        severity: observation.severity,
        kind: result.kind === 'assertion' ? 'failed_assertion' : 'source_suspicion',
        status: record?.finding.status ?? 'open',
        check: { id: result.checkId, version: result.checkVersion },
        observation,
        record,
      };
    }),
  );
}

function countLines(bugs: Bug[]): string[] {
  const of = (kind: FindingKind) => bugs.filter((b) => b.kind === kind);
  const proven = of('failed_assertion');
  const suspected = of('source_suspicion');
  return [
    fact('Proven by a test (assertion checks)', `${proven.length}${bySeverity(proven.map((b) => b.severity))}`),
    fact('Suspected from reading the source (source reviews)', `${suspected.length}${bySeverity(suspected.map((b) => b.severity))}`),
  ];
}

function join(sections: string[]): string {
  return `${sections.join('\n\n')}\n`;
}

/** The whole report of one review as Markdown. */
export function runExportMarkdown(data: RunExport): string {
  const { report, runs } = data;
  const { run, project } = report;
  const rows = checkRows(report);
  const bugs = bugsOf(data);
  const resolved = findingsWith(data, RESOLVING);
  const unsettled = findingsWith(data, NOT_SETTLED);
  const verdicts = rows.filter(({ result }) => result && hasVerdict(result)).length;

  const header = [
    fact('Repository', code(project.repoFullName)),
    fact('Commit', commitText(run)),
    fact('Requested', formatTime(run.createdAt)),
    fact('Finished', run.finishedAt ? formatTime(run.finishedAt) : 'not finished'),
    fact('State', runState(run)),
    fact('Mode', run.mode === 'fixture' ? 'fixture: built-in demo users, repositories and lab, nothing here is a live result' : run.mode),
    fact('Lab runner', run.labRunner ?? 'not reported yet'),
    ...(run.attempt > 1 ? [fact('Attempt', String(run.attempt))] : []),
    fact('Run', `${code(run.id)}, page on the site ${code(`/runs/${run.id}`)}`),
    fact('Exported', `${formatTime(data.exportedAt)}. "State now" below means at this time.`),
  ];

  const resolvedAs = (type: FindingEvent['type']) => resolved.filter(({ event }) => event.type === type).length;
  const openNow = bugs.filter((b) => b.record?.finding.status === 'open').length;
  const summary = [
    fact('Bugs found by this review', `${bugs.length}${isActive(run) ? ' so far' : ''}${bySeverity(bugs.map((b) => b.severity))}${bugs.length > 0 ? `, ${openNow} of them open now` : ''}`),
    ...countLines(bugs),
    fact('Earlier findings settled by this review', `${resolvedAs('verified_fixed')} verified fixed, ${resolvedAs('no_longer_flagged')} no longer flagged`),
    fact(isActive(run) ? 'Checks without a verdict so far' : 'Checks that gave no verdict', `${rows.length - verdicts} of ${rows.length}`),
  ];

  const noBugs = isActive(run)
    ? 'None so far: this review is not finished.'
    : verdicts === 0
      ? 'None, but no check gave a verdict, so this review says nothing about whether the commit has bugs.'
      : 'None by the checks that gave a verdict. That is not proof that there are none.';

  const settledLines = resolved.map(({ record: { finding }, event }) => {
    // A later run can reopen a finding, and an earlier created one can take over as the run that resolved it.
    const since =
      finding.status === 'open'
        ? ' Since then the finding was opened again, and it is open now.'
        : finding.resolvedRunId && finding.resolvedRunId !== run.id
          ? ` The records now name ${runText(finding.resolvedRunId, runs)} as the run that settled it.`
          : '';
    return `- **${inline(finding.title)}** (${finding.severity}): ${FINDING_EVENT_LABELS[event.type]}. ${inline(event.detail)}${since} Finding ${code(finding.id)}, page on the site ${code(`/findings/${finding.id}`)}.`;
  });

  const limits = [
    ...limitLines(report),
    ...(data.otherOpenFindings > 0
      ? [`- ${plural(data.otherOpenFindings, 'other finding')} of this project ${data.otherOpenFindings === 1 ? 'is' : 'are'} open now and not in this report. The export of the project, ${code(`/projects/${project.id}/export`)}, has every finding.`]
      : []),
  ];

  return join([
    `# Bug report: ${inline(project.repoFullName)} at commit ${shortSha(run.commitSha)}`,
    header.join('\n'),
    READING_NOTE,
    '## Model use',
    modelUsageLines(run.modelUsage).join('\n'),
    '## Summary',
    summary.join('\n'),
    '## Checks',
    ...rows.map((row, i) => checkSection(row, i, run)),
    '## Bugs found',
    ...(bugs.length ? bugs.map((bug, i) => bugSection(bug, i, runs, 'this review')) : [noBugs]),
    '## Fixed or no longer flagged in this review',
    settledLines.length ? settledLines.join('\n') : isActive(run) ? 'None so far: findings are updated when the run finishes.' : 'None.',
    '## What this report does not cover',
    limits.join('\n'),
    ...(unsettled.length
      ? [
          'Earlier findings this review was asked about but did not settle:',
          unsettled
            .map(({ record: { finding }, event }) => `- **${inline(finding.title)}** (${code(finding.id)}): ${FINDING_EVENT_LABELS[event.type]}. ${inline(event.detail)}`)
            .join('\n'),
        ]
      : []),
  ]);
}

/** Every finding of a project as Markdown. */
export function projectExportMarkdown(data: ProjectExport): string {
  const { project, runs, latestRun, latestFinished } = data;
  const bugs = sortBugs(
    data.findings.map(({ lastSeen, ...record }) => {
      const { finding } = record;
      const seen = lastSeen ? problemsOf(lastSeen).find(({ result, observation }) => result.checkId === finding.checkId && observation.key === finding.key) : undefined;
      return {
        title: finding.title,
        severity: finding.severity,
        kind: finding.kind,
        status: finding.status,
        check: { id: finding.checkId, version: seen?.result.checkVersion ?? '' },
        observation: seen?.observation ?? null,
        record,
      };
    }),
  );
  const open = bugs.filter((b) => b.status === 'open');
  const count = (status: FindingStatus) => bugs.filter((b) => b.status === status).length;

  const header = [
    fact('Repository', code(project.repoFullName)),
    fact('Default branch', code(project.defaultBranch)),
    fact('Mode', project.mode === 'fixture' ? 'fixture: built-in demo users, repositories and lab, nothing here is a live result' : project.mode),
    fact('Reviews', String(data.runCount)),
    fact('Latest review', latestRun ? `${runText(latestRun.id, runs)}. State: ${runState(latestRun)}` : 'none yet'),
    fact('Project', `page on the site ${code(`/projects/${project.id}`)}`),
    fact('Exported', `${formatTime(data.exportedAt)}. "State now" below means at this time.`),
  ];
  const summary = [
    fact('Findings', `${bugs.length}: ${open.length} open${bySeverity(open.map((b) => b.severity))}, ${count('verified_fixed')} verified fixed, ${count('no_longer_flagged')} no longer flagged`),
    ...countLines(bugs),
  ];
  const limits = latestFinished
    ? [
        `These are the limits of the latest finished review, ${runText(latestFinished.run.id, runs)}. Earlier reviews may have asked for other checks and have limits of their own.`,
        limitLines(latestFinished).join('\n'),
        ...(latestRun && latestRun.id !== latestFinished.run.id
          ? [`A newer review, run ${code(latestRun.id)} on commit ${code(latestRun.commitSha)}, has no results: ${sentence(runState(latestRun))}`]
          : []),
      ]
    : ['No review of this project has finished with results, so this report says nothing about whether the repository has bugs.'];

  return join([
    `# Bug report: all findings of ${inline(project.repoFullName)}`,
    header.join('\n'),
    READING_NOTE,
    '## Summary',
    summary.join('\n'),
    '## Bugs found',
    ...(bugs.length ? bugs.map((bug, i) => bugSection(bug, i, runs, 'the review that last saw this bug')) : ['No finding is recorded for this project. That is not proof that it has no bugs.']),
    '## What this report does not cover',
    ...limits,
  ]);
}

/** A download name made only of letters, digits, dots, dashes and underscores. */
export function exportFileName(repoFullName: string, what: string): string {
  const safe = (text: string) => text.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '').slice(0, 100);
  return `bug-report-${safe(repoFullName.split('/').at(-1) ?? '') || 'repository'}-${safe(what)}.md`;
}
