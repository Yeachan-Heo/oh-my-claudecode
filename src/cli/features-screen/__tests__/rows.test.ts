import { describe, expect, it } from 'vitest';
import { membersOf, pickQuestion, selectableAt, sectionStarts, bundleRowsOf, aboutOf, aboutOfBundle, homeRows, homeTop, bundleTop, pickRows, searchRows, waitingOf, controlOfSwitch, boardOf, type HomeRow, type BundleRow } from '../rows.js';
import { initialState, update, withPending, type Control, type ScreenState } from '../state.js';
import { fixtureCatalog, fixtureModel } from './bundle-fixture.js';

const CATALOG = fixtureCatalog();

function stateOf(): ScreenState {
  return initialState(fixtureModel(), CATALOG);
}

/** The state after a list of keys; each key goes through `update` the way the terminal sends it. */
function after(state: ScreenState, ...keys: string[]): ScreenState {
  return keys.reduce((current, key) => update(current, { type: 'key', key: key as 'down' }).state, state);
}

const SELECTABLE_HOME = (row: HomeRow): boolean => row.kind === 'scope' || row.kind === 'area' || row.kind === 'bundle';
const SELECTABLE_BUNDLE = (row: BundleRow): boolean => row.kind !== 'heading';

describe('rows: the home list', () => {
  it('lists the starter bundles twice: in the starter section and under their own area', () => {
    const rows = homeRows(stateOf());
    const bundleRows = rows.flatMap((row) => (row.kind === 'bundle' ? [row] : []));
    const checks = bundleRows.filter((row) => row.bundle.id === 'checks-all');
    expect(checks.map((row) => row.place)).toEqual(['starter', 'area']);
    expect(bundleRows.filter((row) => row.place === 'starter').map((row) => row.bundle.id)).toEqual([
      'checks-all',
      'chat',
      'paid',
      'fill-code-0',
      'fill-git-0',
      'fill-planning-0',
      'fill-safety-0',
      'fill-memory-0',
    ]);
  });

  it('has twelve areas and at least 80 bundles', () => {
    const rows = homeRows(stateOf());
    expect(rows.filter((row) => row.kind === 'area')).toHaveLength(12);
    expect(CATALOG.bundles.length).toBeGreaterThan(79);
  });

  it('gives thirteen section starts: the starter section and the twelve areas', () => {
    expect(sectionStarts(homeRows(stateOf()))).toHaveLength(13);
  });

  it('counts the features on and to check for the two shortcuts, and the features on for every area', () => {
    const rows = homeRows(stateOf());
    const scopes = rows.flatMap((row) => (row.kind === 'scope' ? [row] : []));
    expect(scopes.map((row) => [row.scope, row.count])).toEqual([
      ['on', 1],
      ['check', 0],
    ]);
    const cost = rows.find((row) => row.kind === 'area' && row.id === 'cost');
    expect(cost).toMatchObject({ kind: 'area', on: 0, total: 11 });
  });

  it('moves the cursor over the selectable rows only, and the header of a section stays on the first line', () => {
    const rows = homeRows(stateOf());
    const first = selectableAt(rows, 2, SELECTABLE_HOME);
    expect(rows[first]).toMatchObject({ kind: 'bundle', place: 'starter' });
    // The cursor is already on the screen, so the top stays; once it leaves the screen, the header comes first.
    expect(homeTop(rows, 2, 0, 10)).toBe(0);
    expect(homeTop(rows, 2, 5, 10)).toBe(2);
  });

  it('keeps the top where it is while the cursor stays on the screen, and moves it only when the cursor leaves', () => {
    const rows = homeRows(stateOf());
    expect(homeTop(rows, 5, 3, 10)).toBe(3);
    expect(homeTop(rows, 1, 4, 10)).toBe(1);
    expect(homeTop(rows, 30, 0, 5)).toBeGreaterThan(0);
  });

  it('the waiting marker of a bundle follows its own changes', () => {
    const state = after(stateOf(), 'down', 'down', ' ');
    expect(state.pending.size).toBe(2);
    expect(waitingOf(state, 'checks-all')).toBe('on');
    expect(waitingOf(state, 'chat')).toBeUndefined();
  });
});

describe('rows: a bundle', () => {
  it('starts with the about row carrying what it is used with, then the core, the choices and the add-ons', () => {
    const rows = bundleRowsOf(stateOf(), 'chat', []);
    expect(rows[0]).toEqual({ kind: 'about', skills: ['configure'] });
    expect(rows.filter((row) => row.kind === 'heading').map((row) => (row.kind === 'heading' ? row.text : ''))).toEqual([
      'Core',
      'Pick at least one: Where the messages go',
      'Add-ons',
    ]);
  });

  it('shows the routes that are on first, then the ready ones, and at least three routes with a "more" line behind the rest', () => {
    const rows = bundleRowsOf(stateOf(), 'multi', []);
    const members = rows.flatMap((row) => (row.kind === 'member' ? [row.control.title] : []));
    expect(members).toEqual(['Way 1', 'Way 2', 'Way 3']);
    expect(rows.at(-1)).toEqual({ kind: 'more', choice: 'ways', hidden: 2 });
  });

  it('keeps the saved order of the routes, and a route with a change waiting keeps its place and stays out of "more"', () => {
    const control = controlOfSwitch(fixtureModel(), 'way-5') as Control;
    const pending: ScreenState['pending'] = new Map([['feature:way-5', { control, to: 'on' as const, force: false, bundle: 'multi' }]]);
    const rows = bundleRowsOf({ ...stateOf(), pending }, 'multi', []);
    expect(rows.flatMap((row) => (row.kind === 'member' ? [row.control.title] : []))).toEqual(['Way 1', 'Way 2', 'Way 3', 'Way 5']);
    expect(rows.at(-1)).toEqual({ kind: 'more', choice: 'ways', hidden: 1 });
  });

  it('orders the routes by the saved files: a route that is on there stays first while its change to off waits', () => {
    const model = fixtureModel();
    const saved = { ...model, features: model.features.map((feature) => (feature.id === 'way-4' ? { ...feature, state: 'on' as const, source: 'settings' as const } : feature)) };
    const control = controlOfSwitch(saved, 'way-4') as Control;
    const pending: ScreenState['pending'] = new Map([['feature:way-4', { control, to: 'off' as const, force: false, bundle: 'multi' }]]);
    const rows = bundleRowsOf({ ...initialState(saved, CATALOG), pending }, 'multi', []);
    expect(rows.flatMap((row) => (row.kind === 'member' ? [row.control.title] : []))).toEqual(['Way 4', 'Way 1', 'Way 2']);
    expect(rows.at(-1)).toEqual({ kind: 'more', choice: 'ways', hidden: 2 });
  });

  it('shows every route once "more" is expanded', () => {
    const rows = bundleRowsOf(stateOf(), 'multi', ['ways']);
    expect(rows.filter((row) => row.kind === 'member')).toHaveLength(5);
    expect(rows.some((row) => row.kind === 'more')).toBe(false);
  });

  it('shows the parts of an "all" choice without a "more" line and without a question', () => {
    const rows = bundleRowsOf(stateOf(), 'checks-all', []);
    expect(rows.find((row) => row.kind === 'heading')).toEqual({
      kind: 'heading',
      text: 'Parts: Edit checks. Each one works without the others.',
    });
    expect(rows.some((row) => row.kind === 'more')).toBe(false);
    expect(rows.filter((row) => row.kind === 'member' && row.role === 'part')).toHaveLength(2);
  });

  it('gives the cursor only to the rows that can take it', () => {
    const rows = bundleRowsOf(stateOf(), 'chat', []);
    const count = rows.filter(SELECTABLE_BUNDLE).length;
    expect(count).toBe(rows.length - rows.filter((row) => row.kind === 'heading').length);
    expect(selectableAt(rows, 0, SELECTABLE_BUNDLE)).toBe(0);
  });

  it('keeps the heading of the section on the first line when the cursor is the first row under it', () => {
    const rows = bundleRowsOf(stateOf(), 'chat', []);
    expect(bundleTop(rows, 1, 3, 4)).toBe(1);
  });
});

describe('rows: picks', () => {
  it('shows the ready routes first and the ones that need setup after them, marked as picked', () => {
    const state = after(stateOf(), 'down', 'down', 'down', ' ');
    expect(pickQuestion(state)?.id).toBe('routes');
    const rows = pickRows(state);
    expect(rows.map((row) => [row.feature, row.ready])).toEqual([
      ['route-dc', true],
      ['route-tg', false],
    ]);
    expect(rows.every((row) => !row.picked)).toBe(true);
  });

  it('filters the routes by the query, by title or by id', () => {
    const state = after(stateOf(), 'down', 'down', 'down', ' ');
    const filtered = { ...state, view: { ...state.view, query: 'tg' } } as ScreenState;
    expect(pickRows(filtered).map((row) => row.feature)).toEqual(['route-tg']);
  });
});

describe('rows: search', () => {
  it('puts the bundles first, then the features, and every match once', () => {
    const state = after(stateOf(), '/');
    const typed = { ...state, view: { name: 'list' as const, scope: { kind: 'search' as const, query: 'chat' }, typing: false, cursor: 0 } } as ScreenState;
    const rows = searchRows(typed);
    expect(rows[0]).toMatchObject({ kind: 'bundle', bundle: { id: 'chat' } });
    const features = rows.filter((row) => row.kind === 'feature');
    expect(features.map((row) => (row.kind === 'feature' ? row.feature.id : ''))).toEqual(['chat-core', 'chat-ledger']);
    expect(features[0]).toMatchObject({ kind: 'feature', home: 'Chat notifications' });
  });

  it('finds a feature by a word of its guide text', () => {
    const state = stateOf();
    const typed = { ...state, view: { name: 'list' as const, scope: { kind: 'search' as const, query: 'marmalade' }, typing: false, cursor: 0 } } as ScreenState;
    expect(searchRows(typed).map((row) => (row.kind === 'feature' ? row.feature.id : row.bundle.id))).toEqual(['route-dc']);
  });
});

describe('rows: about', () => {
  it('gives the description of a bundle with what it does, when it helps and what it needs', () => {
    const about = aboutOfBundle(stateOf(), 'chat');
    expect(about).toMatchObject({
      body: 'Sends messages to a chat, rhubarb style.',
      when: 'When you want to know.',
      after: 'Messages stop when off.',
      need: 'Nothing else.',
    });
  });

  it('leads with "Without it:" for an add-on that has its own text', () => {
    const state = after(stateOf(), 'down', 'down', 'down', 'enter', 'down', 'down', 'down', 'down');
    const about = aboutOf(state);
    expect(about?.lead).toBe('Without it: Messages are not logged.');
  });

  it('has no text for a row that has none', () => {
    expect(aboutOf(after(stateOf(), 'enter', 'enter'))).toBeUndefined();
  });
});

describe('rows: the lookups the screen shares', () => {
  it('lists every switch id that a bundle names, its core, routes, add-ons and uses', () => {
    const bundle = CATALOG.bundles.find((candidate) => candidate.id === 'chat');
    expect(bundle === undefined ? [] : membersOf(bundle)).toEqual(['chat-core', 'route-tg', 'route-dc', 'chat-ledger']);
  });

  it('finds a feature control, and none for an unknown setting', () => {
    const model = fixtureModel();
    expect(controlOfSwitch(model, 'route-dc')?.title).toBe('Route dc');
    expect(controlOfSwitch(model, 'option:OMC_NOT_THERE')).toBeUndefined();
  });

  it('the board of a state counts a bundle once, with its home title for every switch', () => {
    const board = boardOf(stateOf());
    expect(board.homes.get('route-dc')).toBe('Chat notifications');
    expect(board.views.get('chat')?.state).toBe('off');
  });

  it('a bundle view reads the waiting changes: with the route on, the chat bundle counts it', () => {
    const state = after(stateOf(), 'down', 'down', 'down', ' ', ' ', 'enter');
    expect(state.pending.get('feature:route-dc')?.to).toBe('on');
    const now = withPending(fixtureModel(), state.pending);
    expect(now.features.find((feature) => feature.id === 'route-dc')?.state).toBe('on');
    expect(boardOf(state).views.get('chat')?.counter).toEqual({ kind: 'add-ons', on: 0, total: 1 });
  });
});
