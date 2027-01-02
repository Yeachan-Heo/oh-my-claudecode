/**
 * The stable identifier of a project note. It is derived from the time, the category and the text of the note, so two notes never
 * share an id, and a changed note is a new one. The approvals and the memory bundle both name a note through this function, so this
 * module imports nothing at run time but node:crypto: neither of them loads the other to get it.
 */
import { createHash } from 'node:crypto';
import type { CustomNote } from './types.js';

export function noteId(entry: Pick<CustomNote, 'timestamp' | 'category' | 'content'>): string {
  const digest = createHash('sha256').update(`${entry.timestamp}\n${entry.category}\n${entry.content}`).digest('hex');
  return `note-${digest.slice(0, 12)}`;
}
