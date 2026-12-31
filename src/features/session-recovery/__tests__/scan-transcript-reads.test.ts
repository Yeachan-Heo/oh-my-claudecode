// The status line repeats the scan every few seconds, and a transcript can be large: only a session that is listed may have it read.
import { rmSync } from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';

const reads = vi.hoisted(() => [] as string[]);

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
    reads.push(String(args[0]));
    return actual.readFileSync(...args);
  }) as typeof actual.readFileSync;
  return { ...actual, readFileSync };
});

import { BOOT, fixture, roots, sessionRow } from '../../../cli/__tests__/recover-offers-fixture.js';
import { scanSessions } from '../scan.js';

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe('transcript reads of the session scan', () => {
  it('reads the transcript of a listed session, and not that of one that only counts for the age', () => {
    const f = fixture();
    const listed = sessionRow(f, 'listed');
    const reused = sessionRow(f, 'reused', { hostPid: 4343 });
    reads.length = 0;
    const scan = scanSessions({
      globalRoot: f.globalRoot,
      bootTime: BOOT,
      processInfo: (pid) => (pid === 4343 ? { ppid: 1, start: 'NEW', args: 'claude' } : null),
    });

    expect(scan.candidates).toEqual([expect.objectContaining({ sessionId: 'listed', kind: 'interrupted_turn' })]);
    expect(scan.ageOnly).toEqual([expect.objectContaining({ sessionId: 'reused', transcriptPath: reused })]);
    expect(reads).toContain(listed);
    expect(reads).not.toContain(reused);
  });
});
