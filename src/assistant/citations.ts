import type { Store } from '../core/ports.ts';
import type { Citation } from '../core/types.ts';

const ID_IN_TEXT = /\b(run|fnd)_[0-9a-z]{8,40}\b/g;
export const MAX_REPLY_CHARS = 8000;

function isValid(store: Store, userId: string, projectId: string, id: string): boolean {
  if (id.startsWith('run_')) return store.getRun(userId, id)?.projectId === projectId;
  return store.getFinding(userId, id)?.finding.projectId === projectId;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Keeps only references to this user's records in this project. Others are removed from
 * the text and counted in a closing note. The result is clipped to MAX_REPLY_CHARS.
 */
export function checkModelCitations(store: Store, userId: string, projectId: string, reply: string): { content: string; citations: Citation[] } {
  const ids = [...new Set(reply.match(ID_IN_TEXT) ?? [])];
  const citations: Citation[] = [];
  const invalid: string[] = [];
  for (const id of ids) {
    if (isValid(store, userId, projectId, id)) citations.push({ type: id.startsWith('run_') ? 'run' : 'finding', id });
    else invalid.push(id);
  }

  let content = reply;
  for (const id of invalid) {
    const escaped = escapeRegExp(id);
    content = content.replace(new RegExp(`[ \\t]?\\[${escaped}\\]`, 'g'), '').replace(new RegExp(`\\b${escaped}\\b`, 'g'), '');
  }
  content = content.trim();

  const note = invalid.length > 0 ? `(${invalid.length} reference(s) removed: not found in this project's records.)` : '';
  const room = MAX_REPLY_CHARS - (note ? note.length + 2 : 0);
  if (content.length > room) content = `${content.slice(0, Math.max(0, room - 3))}...`;
  if (note) content = content ? `${content}\n\n${note}` : note;
  return { content, citations };
}
