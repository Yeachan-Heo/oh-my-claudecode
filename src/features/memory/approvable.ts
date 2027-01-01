/**
 * Approvable: what a consent approves, and the sha256 the approval must hold for it to be shown. One function names the identifier and
 * the digest of a wiki page, a manual note, a directive and a claim, so the consent filter and the approval writers use the same names.
 *
 * A page is named by its file name and hashed by the bytes of its file, as memory_save stores it. A note, a directive and a claim are
 * named by an identifier that does not depend on the order of their list (noteId, directiveId, the claim id), and hashed by exactly the
 * text the recall shows, so a change to that text ends the approval.
 */
import { createHash } from 'node:crypto';
import { directiveId } from '../../hooks/project-memory/directive-lifecycle.js';
import { noteId } from '../../hooks/project-memory/note-id.js';
import type { Claim } from '../../hooks/wiki/claims.js';
import type { CustomNote, UserDirective } from '../../hooks/project-memory/types.js';

export type ApprovableKind = 'page' | 'note' | 'directive' | 'claim';

export interface Approvable {
  readonly kind: ApprovableKind;
  /** The identifier the approval stores: a page file name, or a stable identifier of a note, a directive or a claim. */
  readonly entryId: string;
  /** The sha256 the approval must hold for the item to be shown, as lowercase hex. */
  readonly sha256: string;
}

export type ApprovableSource =
  | { readonly kind: 'page'; readonly filename: string; readonly fileSha256: string }
  | { readonly kind: 'note'; readonly note: CustomNote }
  | { readonly kind: 'directive'; readonly directive: UserDirective }
  | { readonly kind: 'claim'; readonly claim: Claim };

// A page is named by its file name inside the wiki directory: a single path part ending in .md.
const PAGE_ENTRY_ID = /^[^/\\]+\.md$/;
// A note, a directive or a claim is named by letters, digits, dashes and underscores only, so it never reads as a file name.
const STABLE_ENTRY_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The identifier and the sha256 of one approvable item. The text hashed is the text the recall shows. */
export function approvableOf(source: ApprovableSource): Approvable {
  switch (source.kind) {
    case 'page':
      return { kind: 'page', entryId: source.filename, sha256: source.fileSha256 };
    case 'note':
      return { kind: 'note', entryId: noteId(source.note), sha256: sha256Text(source.note.content) };
    case 'directive':
      return { kind: 'directive', entryId: directiveId(source.directive), sha256: sha256Text(source.directive.directive) };
    case 'claim': {
      const summary = source.claim.frontmatter.recall_summary?.trim() ?? '';
      return { kind: 'claim', entryId: `claim-${sha256Text(source.claim.frontmatter.id).slice(0, 24)}`, sha256: sha256Text(summary) };
    }
  }
}

/** True for an identifier an approval may store: a page file name, or a stable identifier of a note, a directive or a claim. */
export function isApprovableEntryId(entryId: string): boolean {
  return PAGE_ENTRY_ID.test(entryId) || STABLE_ENTRY_ID.test(entryId);
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
