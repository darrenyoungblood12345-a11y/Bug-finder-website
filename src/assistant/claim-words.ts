/**
 * The words the claim reader in citations.ts knows. Two kinds:
 *
 * - words that state an outcome or a state ("passed", "is clean", "no issues"), read as claims
 *   and held against the cited records;
 * - words that state nothing by themselves ("the", "run", "in"), which may stand beside a claim
 *   or a citation.
 *
 * Neither list has to be complete. A word that is on none of them leaves its statement unread,
 * and an unread statement that cites a record always gets the "not checked" note. A word missing
 * here can therefore cost a true reply a needless note, but never let a false one through.
 */

const BE = String.raw`(?:(?:is|are|was|were)(?:n't)?|(?:it|that|everything|all)'s|looks?|looked|seems?|appears?|remains?|stays?|came back|comes back|came out|all)`;
const ADVERBS = String.raw`(?:(?:to be|now|all|still|also|again|currently|completely|fully|totally|perfectly|really|actually|very|quite|both|not|never|no longer) )*`;
const TROUBLE = String.raw`(?:issues?|problems?|errors?|concerns?|bugs?|vulnerabilit(?:y|ies)|findings?)`;
const NOT_ONLY_NEW = String.raw`(?! (?:new|else|more|other|further|additional)\b)`;
const COUNT = String.raw`(?:an?|one|some|several|two|three|\d{1,3})`;

/** "Is clean", "looks good", "was a success": the run or check came out well. */
const WELL = `${BE} ${ADVERBS}(?:clean|green|ok|okay|successful|fine|good|healthy|in order|a success)`;
/** "Is safe", "is correctly set": more than any check here can show, but a failed one shows otherwise. */
const SECURE = `${BE} ${ADVERBS}(?:safe|secure|(?:correctly|properly) (?:set|configured)(?: (?:to|with|as) (?:httponly|secure|samesite))?)`;
const TROUBLE_FREE = `no ${TROUBLE}${NOT_ONLY_NEW}|without (?:any )?(?:${TROUBLE}|failures?)|(?:found|reported|detected|raised) nothing(?: wrong)?${NOT_ONLY_NEW}`;
const TROUBLED = `(?:found|reported|detected|raised|has|have|had|shows?|showed|flagged) ${COUNT} (?:(?!(?:new|other|further|more|additional|fixed|resolved|closed|open)\\b)[a-z]+ )?${TROUBLE}|broke|${BE} ${ADVERBS}broken|${BE} ${ADVERBS}unsuccessful`;
const STILL_THERE = String.raw`still (?:(?:an?|the) )?(?:issue|problem|concern|bug|present|there|exists)`;
const NOT_THERE = String.raw`no longer (?:(?:an?|the) )?(?:issue|problem|concern|bug|present|there|exists)`;
/** "The fix for [fnd_...] is verified", "the fix worked". */
const FIX_WORKS = String.raw`fix(?:es)?\b[^.,;:]{0,80}?\b(?:(?:is|are|was|were|been) (?:now |fully )?(?:verified|confirmed|successful|effective)|worked|works|succeeded)`;
/** Other words for "fixed" and "resolved". They count only after a verb ("is gone") or as a label. */
export const MENDED = /^(?:solved|patched|corrected|repaired|remedied|rectified)$/;
export const OVER = /^(?:closed|addressed|mitigated|eliminated|gone|done)$/;

export const WELL_TOKEN = new RegExp(`^(?:${WELL}|${TROUBLE_FREE})$`);
export const SECURE_TOKEN = new RegExp(`^(?:${SECURE})$`);
export const TROUBLED_TOKEN = new RegExp(`^(?:${TROUBLED})$`);
export const FIX_WORKS_TOKEN = new RegExp(`^(?:${FIX_WORKS})$`);
/** Marks given instead of words: "[fnd_...] ✅". */
export const GOOD_MARK = /^[\u2705\u2714\u2713\u2611\u{1F44D}\u{1F7E2}]$/u;
export const BAD_MARK = /^[\u274C\u2717\u2718\u2716\u{1F534}]$/u;

/**
 * Words that state an outcome. "Open" is a claim only after a verb ("is open", "still open"),
 * as a label ("[fnd_...]: open") or right before a cited finding ("open finding [fnd_...]"):
 * "1 open finding" states nothing. "Closed" and the like need a verb or a label too, and
 * "succeeded" a run or a check that did.
 */
export const CLAIM_WORDS = String.raw`\b(?:${[
  String.raw`no longer (?:flagged|reported)`,
  String.raw`nothing (?:(?:was|is|has been) )?flagged`,
  `flagged (?:nothing|no (?:findings|issues|problems|suspicions))${NOT_ONLY_NEW}`,
  'no failures',
  FIX_WORKS,
  STILL_THERE,
  NOT_THERE,
  TROUBLED,
  TROUBLE_FREE,
  WELL,
  SECURE,
  String.raw`(?:was|were|is|did)(?: not|n't) run`,
  String.raw`first (?:seen|found|flagged|reported)|last seen|opened`,
  'un(?:fixed|resolved)',
  String.raw`failed to pass`,
  'pass(?:es|ed|ing)?|fail(?:s|ed|ing)?|succeed(?:s|ed)?|skipped|flagged|fixed|remediated|resolved|reopened|open',
  'closed|addressed|mitigated|eliminated|gone|done|solved|patched|corrected|repaired|remedied|rectified',
  String.raw`remains?(?=\s*(?:[.!;]|$))`,
].join('|')})\b`;
/** Words that are a claim only as a label ("[run_...]: clean"), and marks. */
export const LABEL_WORDS = /^(?:clean|green|ok|okay|successful|success|good|fine)$/;
export const CLAIM_OR_LABEL = String.raw`${CLAIM_WORDS}|\b(?:clean|green|ok|okay|successful|success|good|fine)\b|[\u2705\u2714\u2713\u2611\u{1F44D}\u{1F7E2}\u274C\u2717\u2718\u2716\u{1F534}]`;

/** "Should be fixed", "will pass", "to be fixed", "is being fixed", "almost fixed": not a present state. */
export const NOT_YET =
  /(?:\b(?:should|must|ought|needs?|can|cannot|can't|could|may|might|will|would|shall|won't|being|almost|nearly|partly|partially|mostly|(?<!\b(?:continues?|continued|starts?|started|begins?|began|seems?|appears?|managed) )to)|'ll|'d)\s+(?:(?:to|not|be|been|get|have|has|also|first|soon|now|then|still|both|all|again|[a-z]+ly)\s+){0,6}$/i;
/** "I recommend getting [fnd_...] fixed": advice, wherever it stands before the claim. */
export const ADVICE = /\b(?:recommend\w*|suggest\w*|advise\w*|propos\w*|getting|get|want\w*|prefer\w*|plan\w*|prioriti\w*|aim\w*|please|ensure|make sure)\b/i;
/** "Is fixed by setting the flag" says how, not that it was done. */
export const PRESENT_BEFORE = /\b(?:is|are|gets?)\s+(?:[a-z]+\s+)?$/i;
export const BY_DOING = /^\s+by\s+(?:[a-z]+ly\s+)?[a-z]+ing\b/i;
/** After these, a claim is about some other moment than now. */
export const OTHER_TIME = /\b(?:once|when|whenever|until|till|after|before|as soon as|provided|assuming|used to|earlier|previously|originally)\b/i;
/** "1 passed", "2 of 3 checks failed", "failed 1 check": a count, which says nothing about which. */
const NUMBER = String.raw`(?:\d+|zero|one|two|three|four|five|six)`;
export const COUNT_BEFORE = new RegExp(
  String.raw`(?<!\b(?:run|all|both|the|version|commit|checks?|these|those)\s)(?<![\w.-])${NUMBER}\s+(?:(?:out\s+)?of\s+(?:(?:the|its|all)\s+)?${NUMBER}\s+)?(?:(?:lab|source)\s+)?(?:(?:checks?|tests?|reviews?|findings?|issues?|problems?|has|have|had|was|were|is|are|been)\s+)*$`,
  'i',
);
export const COUNT_AFTER = new RegExp(String.raw`^\s+(?:only\s+)?${NUMBER}\s+(?:(?:out\s+)?of|checks?|tests?|reviews?)\b`, 'i');
/** What may follow "is clean" or "no issues" for it to stand by itself: "is good practice" does not. */
export const STANDS_ALONE =
  /^\s*(?:$|[^\w\s]|x{2,}|(?:(?:were|was|are|is|have been|has been)\s+)?(?:found|reported|detected|seen|raised|left|remain(?:s|ing)?|in|for|at|on|by|as|now|again|here|there|too|and|but|since|with)\b)/i;
/** "The review of [fnd_...] is done" is about the review. */
export const ABOUT_SOMETHING_ELSE = /\b(?!(?:finding|findings|problem|issue|bug|vulnerability|suspicion|fix|flag|cookie|check)\b)[a-z]+\s+(?:of|for|on|about)\s*[^\w\s]*x{8,}\W*$/i;
/** "Did not", "is not yet": the claim before it, denied. */
export const ELIDED_NOT = /\b(?:is|are|was|were|has|have|did|does|do)(?:\s+not|n't)(?:\s+yet)?\W*$/i;
/** A part of a sentence that says something of its own, so it is read on its own. */
export const PREDICATE = /\b(?:is|are|was|were|has|have|had|does|lacks?|looks?|seems?|appears?|remains?|became|works?)\b/i;

const words = (text: string): string[] => text.split(/\s+/).filter((w) => w !== '');

/** Words that only point at a record. A statement made of these alone says nothing about it. */
const POINTING = new Set(
  words(`a about above again also an and are as at below between both by check checks commit commits compare compared detail details
    earlier earliest evidence finding findings first following for from i id ids in information is it its last latest link links my
    more newest of older oldest on or our previous project record records refer report reports repository result results review reviews run runs
    second see that the these this those to what which with your here's that's it's how`),
);

/** Words that may stand beside a claim without adding one. */
const NEUTRAL = new Set([
  ...POINTING,
  ...words(`actually afterwards already although any app application assertion assertions attribute attributes be became
    because been before after being bug bugs but code completely confirmed cookie cookies currently did do does during each either
    entire every everything fact finally find finds flag flagging flags found fully had has have header headers here how however if
    indeed input into issue issues itself kept keep keeps lab later leaving log logging logs looks may
    meaning model named namely neither nor now observed once one other output problem problems re remain remains reported
    same-check saw seen session set setting shown shows since so source started starting status stayed still stopped
    suspicion suspicions than their them then there therefore they though thus time today too two unlike user verified was were
    when where whereas whether while who will would yes yet you called says according recorded values value vulnerability vulnerabilities samesite httponly
    continues continue continued went both all neither did likewise security test tests tested`),
]);
/** Words that say something of a record even where a title or a check's name contains them. */
const NEVER_NEUTRAL = new Set(words('is not no without out secure safe clean set stays good open closed lack lacks lacking missing logged'));

export function pointsOnly(word: string): boolean {
  return POINTING.has(word);
}

export function isNeutral(word: string): boolean {
  return NEUTRAL.has(word);
}

/** Whether a word of a record's title may stand beside a claim. */
export function neutralInTitle(word: string): boolean {
  return !NEVER_NEUTRAL.has(word) && !new RegExp(`^(?:${CLAIM_WORDS})$`, 'i').test(word);
}
