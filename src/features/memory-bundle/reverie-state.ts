import { canonical, type PageState } from '../../hooks/wiki/lifecycle.js';

/**
 * The state of a library page as the reverie import decides it: from the database entry, the page as it is now, the reverie id the
 * page replaces, the state the import last gave the page, and whether the import changed its text.
 */

/** What the database says about the entry of a page. `by` is the page that replaces it, or null when the library has none. */
export type SourceState =
  | { kind: 'active' }
  | { kind: 'replaced'; toId: string; by: string | null }
  | { kind: 'held'; reason: string }
  | { kind: 'absent' };

export interface StateInput {
  source: SourceState;
  /** The state of the page now; null when its lifecycle value is unknown. */
  page: PageState | null;
  /** The reverie id of the page that `page.by` names, or null. */
  pointedId: string | null;
  /** The state the import itself last gave the page. */
  base: PageState;
  textChanged: boolean;
}

export type StateStep =
  | { kind: 'keep' }
  | { kind: 'held'; reason: string }
  | { kind: 'user'; reason: string }
  | { kind: 'blocked'; reason: string }
  | { kind: 'set'; state: PageState };

function agrees({ source, page, pointedId }: StateInput): boolean {
  if (page === null) return false;
  switch (source.kind) {
    case 'active': return page.kind === 'active';
    case 'absent': return page.kind !== 'active';
    case 'replaced': return page.kind === 'superseded' && (source.by !== null ? page.by === source.by : pointedId === source.toId);
    case 'held': return true;
  }
}

/** The one step the import takes for the state of a page. */
export function nextState(input: StateInput): StateStep {
  const { source, page, base, textChanged } = input;
  if (source.kind === 'held') return { kind: 'held', reason: source.reason };
  if (agrees(input)) return { kind: 'keep' };
  if (canonical(page) !== canonical(base)) {
    return {
      kind: 'user',
      reason: page?.kind === 'active'
        ? 'undone by the user; the import does not apply it again'
        : 'withdrawn or replaced outside this import; not changed',
    };
  }
  let state: PageState;
  if (source.kind === 'active') state = { kind: 'active' };
  else if (source.kind === 'absent') state = { kind: 'withdrawn' };
  else if (source.by === null) return { kind: 'blocked', reason: 'the page that replaces it is not in the library' };
  else state = { kind: 'superseded', by: source.by };
  if (base.kind === 'active' && textChanged) return { kind: 'blocked', reason: 'the page was changed by hand; not withdrawn or replaced' };
  return { kind: 'set', state };
}
