import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ralphVerify } from '../commands/ralph.js';

const tempRoots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-ralph-verify-timeout-'));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('ralph verify: a feedback command that times out', () => {
  it('[D00588] exits 1 when the same command times out again after the baseline recorded that timeout', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "setTimeout(() => {}, 5000)"' } }));
    const session = 'ralph-verify-timeout';

    expect(ralphVerify({ session, writeBaseline: true, timeoutMs: 1000 }, dir)).toBe(0);
    expect(ralphVerify({ session, timeoutMs: 1000 }, dir)).toBe(1);
  }, 30000);
});
