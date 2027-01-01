import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRuleRunner } from '../../event-rules/run.js';
import { createWatcher, type WatchOptions } from '../loop.js';

// Every rule runner the watcher opens is a stand-in that counts its calls. The watchers below take no injected runner,
// so this is the only path that opens one.
vi.mock('../../event-rules/run.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../event-rules/run.js')>();
  return {
    ...actual,
    createRuleRunner: vi.fn(() => ({ tick: vi.fn(() => Promise.resolve()), close: vi.fn(() => Promise.resolve()) })),
  };
});

const OPTIONS: WatchOptions = { gitRepos: [], intervalMs: 15_000, staleMs: 600_000, keywords: [], tmux: false };

/** The rule runners the watcher has opened so far, in the order they were opened. */
function openedRunners() {
  return vi.mocked(createRuleRunner).mock.results.map((result) => result.value);
}

afterEach(() => {
  vi.mocked(createRuleRunner).mockClear();
});

describe('event-watch rule runner across close and reopen', () => {
  it('reopen opens a new rule runner that ticks, and the runner closed before is not ticked again', async () => {
    const watcher = createWatcher(OPTIONS);
    expect(createRuleRunner).toHaveBeenCalledTimes(1);
    const [first] = openedRunners();
    await watcher.tick(0);
    expect(first!.tick).toHaveBeenCalledTimes(1);

    await watcher.close();
    expect(first!.close).toHaveBeenCalledTimes(1);

    watcher.reopen();
    expect(createRuleRunner).toHaveBeenCalledTimes(2);
    await watcher.tick(60_000);
    const [, second] = openedRunners();
    expect(second!.tick).toHaveBeenCalledTimes(1);
    expect(first!.tick).toHaveBeenCalledTimes(1);

    await watcher.close();
  });
});
