/**
 * The step the reverie import takes for the state of one page. Each case gives the database entry, the page now, and the state the
 * import last gave the page, and names the one step nextState takes.
 */
import { describe, expect, it } from 'vitest';
import type { PageState } from '../../../hooks/wiki/lifecycle.js';
import { type SourceState, type StateInput, type StateStep, nextState } from '../reverie-state.js';

const ACTIVE: PageState = { kind: 'active' };
const WITHDRAWN: PageState = { kind: 'withdrawn' };
const replacedBy = (by: string): PageState => ({ kind: 'superseded', by });

const ACTIVE_SOURCE: SourceState = { kind: 'active' };
const ABSENT_SOURCE: SourceState = { kind: 'absent' };
const replacedSource = (toId: string, by: string | null): SourceState => ({ kind: 'replaced', toId, by });

const USER_UNDID = 'undone by the user; the import does not apply it again';
const USER_CHANGED = 'withdrawn or replaced outside this import; not changed';
const NO_TARGET = 'the page that replaces it is not in the library';
const CHANGED_BY_HAND = 'the page was changed by hand; not withdrawn or replaced';

function input(
  source: SourceState,
  page: PageState | null,
  base: PageState,
  extra: Partial<Pick<StateInput, 'pointedId' | 'textChanged'>> = {},
): StateInput {
  return { source, page, base, pointedId: null, textChanged: false, ...extra };
}

const cases: Array<{ name: string; input: StateInput; expected: StateStep }> = [
  {
    name: 'keeps an active page that the database still has active',
    input: input(ACTIVE_SOURCE, ACTIVE, ACTIVE),
    expected: { kind: 'keep' },
  },
  {
    name: 'sets an active page to the replacement the database names',
    input: input(replacedSource('x-id', 'x.md'), ACTIVE, ACTIVE),
    expected: { kind: 'set', state: replacedBy('x.md') },
  },
  {
    name: 'keeps a page already replaced by the page the database names',
    input: input(replacedSource('x-id', 'x.md'), replacedBy('x.md'), replacedBy('x.md')),
    expected: { kind: 'keep' },
  },
  {
    name: 'moves a replaced page to the new replacement the database names',
    input: input(replacedSource('y-id', 'y.md'), replacedBy('x.md'), replacedBy('x.md')),
    expected: { kind: 'set', state: replacedBy('y.md') },
  },
  {
    name: 'sets a replaced page back to active when the database drops the replacement',
    input: input(ACTIVE_SOURCE, replacedBy('x.md'), replacedBy('x.md')),
    expected: { kind: 'set', state: ACTIVE },
  },
  {
    name: 'sets a page to its replacement again when the database brings the replacement back',
    input: input(replacedSource('x-id', 'x.md'), ACTIVE, ACTIVE),
    expected: { kind: 'set', state: replacedBy('x.md') },
  },
  {
    name: 'sets an active page withdrawn when its entry left the database',
    input: input(ABSENT_SOURCE, ACTIVE, ACTIVE),
    expected: { kind: 'set', state: WITHDRAWN },
  },
  {
    name: 'keeps a withdrawn page whose entry is still gone',
    input: input(ABSENT_SOURCE, WITHDRAWN, WITHDRAWN),
    expected: { kind: 'keep' },
  },
  {
    name: 'sets a withdrawn page active when its entry comes back',
    input: input(ACTIVE_SOURCE, WITHDRAWN, WITHDRAWN),
    expected: { kind: 'set', state: ACTIVE },
  },
  {
    name: 'sets a withdrawn page to its replacement when its entry comes back already replaced',
    input: input(replacedSource('x-id', 'x.md'), WITHDRAWN, WITHDRAWN),
    expected: { kind: 'set', state: replacedBy('x.md') },
  },
  {
    name: 'keeps a replaced page whose entry left the database',
    input: input(ABSENT_SOURCE, replacedBy('x.md'), replacedBy('x.md')),
    expected: { kind: 'keep' },
  },
  {
    name: 'sets a chained page back to active when its replacement left the database',
    input: input(ACTIVE_SOURCE, replacedBy('b.md'), replacedBy('b.md')),
    expected: { kind: 'set', state: ACTIVE },
  },
  {
    name: 'keeps the middle of a chain whose entry left the database',
    input: input(ABSENT_SOURCE, replacedBy('c.md'), replacedBy('c.md')),
    expected: { kind: 'keep' },
  },
  {
    name: 'keeps the end of a chain that is still active',
    input: input(ACTIVE_SOURCE, ACTIVE, ACTIVE),
    expected: { kind: 'keep' },
  },
  {
    name: 'keeps a replacement whose target left the database when the reverie id still matches',
    input: input(replacedSource('b-id', null), replacedBy('b.md'), replacedBy('b.md'), { pointedId: 'b-id' }),
    expected: { kind: 'keep' },
  },
  {
    name: 'moves a chained page to the replacement the database names after its target left',
    input: input(replacedSource('c-id', 'c.md'), replacedBy('b.md'), replacedBy('b.md'), { pointedId: 'b-id' }),
    expected: { kind: 'set', state: replacedBy('c.md') },
  },
  {
    name: 'replaces an active page with a target that is itself replaced',
    input: input(replacedSource('b-id', 'b.md'), ACTIVE, ACTIVE),
    expected: { kind: 'set', state: replacedBy('b.md') },
  },
  {
    name: 'keeps a replaced page whose replacement is left out of this import by tag',
    input: input(replacedSource('x-id', null), replacedBy('x.md'), replacedBy('x.md'), { pointedId: 'x-id' }),
    expected: { kind: 'keep' },
  },
  {
    name: 'keeps a replaced page whose replacement text changed',
    input: input(replacedSource('x-id', 'x.md'), replacedBy('x.md'), replacedBy('x.md'), { textChanged: true }),
    expected: { kind: 'keep' },
  },
  {
    name: 'reports an entry the import holds',
    input: input({ kind: 'held', reason: 'excluded by tag' }, ACTIVE, ACTIVE),
    expected: { kind: 'held', reason: 'excluded by tag' },
  },
  {
    name: 'blocks a replacement whose page is not in the library',
    input: input(replacedSource('x-id', null), ACTIVE, ACTIVE),
    expected: { kind: 'blocked', reason: NO_TARGET },
  },
  {
    name: 'blocks withdrawing an active page whose text was changed by hand',
    input: input(ABSENT_SOURCE, ACTIVE, ACTIVE, { textChanged: true }),
    expected: { kind: 'blocked', reason: CHANGED_BY_HAND },
  },
  {
    name: 'sets a replaced page with changed text active again without touching the text',
    input: input(ACTIVE_SOURCE, replacedBy('x.md'), replacedBy('x.md'), { textChanged: true }),
    expected: { kind: 'set', state: ACTIVE },
  },
  {
    name: 'reports a replacement the user undid without applying it again',
    input: input(replacedSource('x-id', 'x.md'), ACTIVE, replacedBy('x.md')),
    expected: { kind: 'user', reason: USER_UNDID },
  },
  {
    name: 'keeps an active page the user has kept active while an older copy still says replaced',
    input: input(ACTIVE_SOURCE, ACTIVE, replacedBy('x.md')),
    expected: { kind: 'keep' },
  },
  {
    name: 'reports a withdrawal the user undid',
    input: input(ABSENT_SOURCE, ACTIVE, WITHDRAWN),
    expected: { kind: 'user', reason: USER_UNDID },
  },
  {
    name: 'reports a withdrawn page that someone else hid',
    input: input(ACTIVE_SOURCE, WITHDRAWN, ACTIVE),
    expected: { kind: 'user', reason: USER_CHANGED },
  },
];

describe('nextState', () => {
  it.each(cases)('$name', ({ input: value, expected }) => {
    expect(nextState(value)).toEqual(expected);
  });
});
