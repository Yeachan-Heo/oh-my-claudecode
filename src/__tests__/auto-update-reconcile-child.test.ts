import { describe, it, expect } from 'vitest';
import { runReconcileChild } from '../features/auto-update.js';

// Real child processes, no mocks: the update-reconcile child must hand its stderr to the caller.
describe('runReconcileChild with a real child process', () => {
  it('forwards the stderr warning of a successful child when not verbose', () => {
    const lines: string[] = [];

    runReconcileChild(
      process.execPath,
      ['-e', "console.error('Warning: hand edit in CLAUDE.md')"],
      { timeout: 30_000 },
      false,
      (text) => lines.push(text),
    );

    expect(lines.join('\n')).toBe('Warning: hand edit in CLAUDE.md');
  });

  it('throws with the exit status and keeps the child stderr when the child fails', () => {
    expect(() => runReconcileChild(
      process.execPath,
      ['-e', "console.error('reconcile boom'); process.exit(3)"],
      { timeout: 30_000 },
      false,
      () => undefined,
    )).toThrow(/reconcile boom/);
  });
});
