import type { Store } from '../core/ports.ts';
import type { Citation } from '../core/types.ts';

/** A run or finding id standing on its own: not glued to other word characters on either side. */
const ID_SOURCE = String.raw`(?<![A-Za-z0-9_])(?:run|fnd)_[0-9a-z]{8,40}(?![A-Za-z0-9_])`;
/** An id, optionally wrapped in square brackets (with one optional space or tab before the bracket). */
const ID_WITH_BRACKETS = new RegExp(String.raw`([ \t]?\[)?(${ID_SOURCE})(\])?`, 'g');
const ID_IN_TEXT = new RegExp(ID_SOURCE, 'g');
const TRAILING_WORD = /[A-Za-z0-9_]+$/;
const WORD_CHAR = /[A-Za-z0-9_]/;
const ELLIPSIS = '...';
export const MAX_REPLY_CHARS = 8000;

function isValid(store: Store, userId: string, projectId: string, id: string): boolean {
  if (id.startsWith('run_')) return store.getRun(userId, id)?.projectId === projectId;
  return store.getFinding(userId, id)?.finding.projectId === projectId;
}

/**
 * Clips to at most `max` characters (ellipsis included). When the cut falls inside a word,
 * the partial word is dropped too, so a cut-off id can never be left at the end.
 */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = Math.max(0, max - ELLIPSIS.length);
  let head = text.slice(0, cut);
  if (WORD_CHAR.test(text.charAt(cut)) && WORD_CHAR.test(head.charAt(head.length - 1))) head = head.replace(TRAILING_WORD, '');
  return `${head.trimEnd()}${ELLIPSIS}`;
}

function idsIn(text: string): string[] {
  return [...new Set(text.match(ID_IN_TEXT) ?? [])];
}

/**
 * Keeps only references to this user's records in this project. Others are removed from
 * the text and counted in a closing note. The reply is clipped to MAX_REPLY_CHARS first,
 * and `citations` lists only the valid ids that remain in the stored text.
 */
export function checkModelCitations(store: Store, userId: string, projectId: string, reply: string): { content: string; citations: Citation[] } {
  const clipped = clip(reply.trim(), MAX_REPLY_CHARS);

  const validity = new Map<string, boolean>();
  for (const id of idsIn(clipped)) validity.set(id, isValid(store, userId, projectId, id));
  let removed = 0;
  for (const ok of validity.values()) if (!ok) removed += 1;

  let content = clipped;
  if (removed > 0) {
    content = clipped
      .replace(ID_WITH_BRACKETS, (match: string, open: string | undefined, id: string, close: string | undefined) => {
        if (validity.get(id) !== false) return match;
        return open && close ? '' : `${open ?? ''}${close ?? ''}`;
      })
      .trim();
  }

  const note = removed > 0 ? `(${removed} reference(s) removed: not found in this project's records.)` : '';
  const room = MAX_REPLY_CHARS - (note ? note.length + 2 : 0);
  content = clip(content, room);
  if (note) content = content ? `${content}\n\n${note}` : note;

  const citations: Citation[] = idsIn(content)
    .filter((id) => validity.get(id) === true)
    .map((id) => ({ type: id.startsWith('run_') ? 'run' : 'finding', id }));
  return { content, citations };
}
