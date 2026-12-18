import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchCommand } from '../commands/watch.js';

describe('omc watch comments', () => {
  let previousWatch: string | undefined;

  beforeEach(() => {
    previousWatch = process.env.OMC_WATCH;
    delete process.env.OMC_WATCH;
    process.exitCode = undefined;
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    if (previousWatch === undefined) delete process.env.OMC_WATCH;
    else process.env.OMC_WATCH = previousWatch;
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('refuses to start unless OMC_WATCH=1', async () => {
    await watchCommand().parseAsync(['comments'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('OMC_WATCH=1'));
  });

  it('rejects a pane id that is not a tmux pane', async () => {
    process.env.OMC_WATCH = '1';
    await watchCommand().parseAsync(['comments', '--pane', 'herdr-7'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('tmux pane'));
  });

  it('rejects an unknown sink', async () => {
    process.env.OMC_WATCH = '1';
    await watchCommand().parseAsync(['comments', '--sink', 'smoke', '--pane', '%1'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Unknown sink'));
  });
});
