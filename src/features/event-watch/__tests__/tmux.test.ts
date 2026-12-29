import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readEventWatchConfig } from '../config.js';
import type { WatchEvent } from '../types.js';
import { createTmuxState, observeTmuxPanes } from '../tmux.js';

const MINUTE = 60_000;
const options = { staleMs: 10 * MINUTE, keywords: ['deploy'] };

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-event-watch-tmux-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function collector(): { events: WatchEvent[]; emit: (event: WatchEvent) => Promise<'sent'> } {
  const events: WatchEvent[] = [];
  return { events, emit: async (event) => { events.push(event); return 'sent'; } };
}

describe('event-watch tmux observer', () => {
  it('reports one tmux-stale when the same tail comes back three times across the stale window', async () => {
    const state = createTmuxState();
    const { events, emit } = collector();
    const panes = [{ id: '%1', content: 'idle prompt' }];
    await observeTmuxPanes(state, panes, 0, options, emit);
    await observeTmuxPanes(state, panes, 11 * MINUTE, options, emit);
    await observeTmuxPanes(state, panes, 22 * MINUTE, options, emit);

    const stale = events.filter((event) => event.event === 'tmux-stale');
    expect(stale).toHaveLength(1);
    expect(stale[0].eventId).toMatch(/^tmux:%1:stale:/);
  });

  it('reports a new tail line that matches a keyword, with token values masked', async () => {
    const state = createTmuxState();
    const { events, emit } = collector();
    await observeTmuxPanes(state, [{ id: '%2', content: 'ready' }], 0, options, emit);
    await observeTmuxPanes(
      state,
      [{ id: '%2', content: 'ready\ndeploy failed with ghp_abcdefghijklmnop1234' }],
      15_000,
      options,
      emit,
    );

    const keyword = events.filter((event) => event.event === 'tmux-keyword');
    expect(keyword).toHaveLength(1);
    expect(keyword[0].detail).toContain('ghp_****');
    expect(keyword[0].detail).not.toContain('abcdefghijklmnop1234');
  });

  it('reports a keyword line that is not the last line of the pane', async () => {
    const state = createTmuxState();
    const { events, emit } = collector();
    await observeTmuxPanes(state, [{ id: '%4', content: 'ready' }], 0, options, emit);
    await observeTmuxPanes(state, [{ id: '%4', content: 'deploy failed\n> \n[status bar]' }], 15_000, options, emit);
    expect(events.map((event) => event.event)).toEqual(['tmux-keyword']);
    expect(events[0].detail).toContain('deploy failed');
  });

  it('gives a line that shows up again later a new id, so it is reported again', async () => {
    const state = createTmuxState();
    const { events, emit } = collector();
    await observeTmuxPanes(state, [{ id: '%5', content: 'ready' }], 0, options, emit);
    await observeTmuxPanes(state, [{ id: '%5', content: 'ready\ndeploy failed' }], 15_000, options, emit);
    await observeTmuxPanes(state, [{ id: '%5', content: 'ready' }], 30_000, options, emit);
    await observeTmuxPanes(state, [{ id: '%5', content: 'ready\ndeploy failed' }], 45_000, options, emit);
    const keyword = events.filter((event) => event.event === 'tmux-keyword');
    expect(keyword).toHaveLength(2);
    expect(keyword[0].eventId).not.toBe(keyword[1].eventId);
  });

  it('reports a keyword line again on a later sample when nothing delivered it', async () => {
    const state = createTmuxState();
    const events: WatchEvent[] = [];
    let outcome: 'sent' | 'undelivered' = 'undelivered';
    const emit = async (event: WatchEvent): Promise<'sent' | 'undelivered'> => {
      events.push(event);
      return outcome;
    };
    await observeTmuxPanes(state, [{ id: '%6', content: 'ready' }], 0, options, emit);
    await observeTmuxPanes(state, [{ id: '%6', content: 'ready\ndeploy failed' }], 15_000, options, emit);
    outcome = 'sent';
    await observeTmuxPanes(state, [{ id: '%6', content: 'ready\ndeploy failed' }], 30_000, options, emit);
    await observeTmuxPanes(state, [{ id: '%6', content: 'ready\ndeploy failed' }], 45_000, options, emit);
    expect(events.map((event) => event.event)).toEqual(['tmux-keyword', 'tmux-keyword']);
    expect(events[1].detail).toContain('deploy failed');
  });

  it('sends a stale report again on a later sample when nothing delivered it', async () => {
    const state = createTmuxState();
    const events: WatchEvent[] = [];
    let outcome: 'sent' | 'undelivered' = 'undelivered';
    const emit = async (event: WatchEvent): Promise<'sent' | 'undelivered'> => {
      events.push(event);
      return outcome;
    };
    const panes = [{ id: '%7', content: 'idle prompt' }];
    await observeTmuxPanes(state, panes, 0, options, emit);
    await observeTmuxPanes(state, panes, 11 * MINUTE, options, emit);
    outcome = 'sent';
    await observeTmuxPanes(state, panes, 12 * MINUTE, options, emit);
    await observeTmuxPanes(state, panes, 13 * MINUTE, options, emit);
    expect(events.map((event) => event.eventId)).toEqual(['tmux:%7:stale:0', 'tmux:%7:stale:0']);
  });

  it('counts a stale report that is switched off in the configuration as handled', async () => {
    const state = createTmuxState();
    const events: WatchEvent[] = [];
    const emit = async (event: WatchEvent): Promise<'disabled'> => {
      events.push(event);
      return 'disabled';
    };
    const panes = [{ id: '%10', content: 'idle prompt' }];
    await observeTmuxPanes(state, panes, 0, options, emit);
    await observeTmuxPanes(state, panes, 11 * MINUTE, options, emit);
    await observeTmuxPanes(state, panes, 12 * MINUTE, options, emit);
    expect(events.filter((event) => event.event === 'tmux-stale')).toHaveLength(1);
  });

  it('does not restart the stale clock when a keyword line is retried on an unchanged pane', async () => {
    const state = createTmuxState();
    const events: WatchEvent[] = [];
    let outcome: 'sent' | 'undelivered' = 'undelivered';
    const emit = async (event: WatchEvent): Promise<'sent' | 'undelivered'> => {
      events.push(event);
      return outcome;
    };
    await observeTmuxPanes(state, [{ id: '%8', content: 'ready' }], 0, options, emit);
    await observeTmuxPanes(state, [{ id: '%8', content: 'ready\ndeploy failed' }], 1_000, options, emit);
    outcome = 'sent';
    await observeTmuxPanes(state, [{ id: '%8', content: 'ready\ndeploy failed' }], 2_000, options, emit);
    await observeTmuxPanes(state, [{ id: '%8', content: 'ready\ndeploy failed' }], 10 * MINUTE + 1_000, options, emit);
    expect(events.filter((event) => event.event === 'tmux-stale').map((event) => event.eventId)).toEqual(['tmux:%8:stale:1000']);
  });

  it('keeps a pane whose read failed as it was, so a keyword line is not sent again', async () => {
    const state = createTmuxState();
    const { events, emit } = collector();
    await observeTmuxPanes(state, [{ id: '%9', content: 'ready' }], 0, options, emit);
    await observeTmuxPanes(state, [{ id: '%9', content: 'ready\ndeploy failed' }], 15_000, options, emit);
    await observeTmuxPanes(state, [{ id: '%9', content: null }], 30_000, options, emit);
    await observeTmuxPanes(state, [{ id: '%9', content: 'ready\ndeploy failed' }], 45_000, options, emit);
    expect(events.map((event) => event.event)).toEqual(['tmux-keyword']);
  });

  it('reports nothing for a keyword that is already in the first tail seen', async () => {
    const state = createTmuxState();
    const { events, emit } = collector();
    await observeTmuxPanes(state, [{ id: '%3', content: 'deploy done' }], 0, options, emit);
    expect(events).toEqual([]);
  });
});

describe('event-watch config', () => {
  it('reads tmux keywords and subscriptions from the eventWatch section', () => {
    const file = join(dir, '.omc-config.json');
    writeFileSync(file, JSON.stringify({
      eventWatch: {
        tmux: { keywords: ['deploy'] },
        subscriptions: [{
          name: 'gate',
          endpointEnv: 'GATE_WS_URL',
          filter: { pointer: '/type', value: 'gate' },
          projection: ['/id'],
          adapter: ['node', 'adapter.mjs'],
        }],
      },
    }));
    expect(readEventWatchConfig(file)).toEqual({
      tmuxKeywords: ['deploy'],
      subscriptions: [{
        name: 'gate',
        endpointEnv: 'GATE_WS_URL',
        filter: { pointer: '/type', value: 'gate' },
        projection: ['/id'],
        adapter: ['node', 'adapter.mjs'],
      }],
    });
  });

  it('returns empty settings when the file is missing and rejects a malformed keyword list', () => {
    expect(readEventWatchConfig(join(dir, 'missing.json'))).toEqual({ tmuxKeywords: [], subscriptions: [] });
    const file = join(dir, 'bad.json');
    writeFileSync(file, JSON.stringify({ eventWatch: { tmux: { keywords: 'deploy' } } }));
    expect(() => readEventWatchConfig(file)).toThrow(/keywords/);
  });
});
