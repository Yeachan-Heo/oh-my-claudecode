/**
 * The project of a bound tool session (toolProjectRoot): the literal git toplevel of the session directory, or the
 * directory itself outside git. A missing directory is refused; the process root is never used in its place.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toolProjectRoot } from '../worktree-paths.js';

const gitAvailable = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

let scratch: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'omc-tool-root-')));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe('toolProjectRoot for a bound session', () => {
  it('keeps a session outside git in its own directory, not the process root', () => {
    const session = join(scratch, 'notes');
    mkdirSync(session);
    expect(toolProjectRoot(session)).toBe(session);
  });

  it('refuses a session directory that does not exist', () => {
    expect(() => toolProjectRoot(join(scratch, 'missing'))).toThrow(/does not exist or is not accessible/);
  });

  it.skipIf(!gitAvailable)('uses the git toplevel of a session in a subdirectory', () => {
    const repo = join(scratch, 'repo');
    const sub = join(repo, 'pkg');
    mkdirSync(sub, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    expect(toolProjectRoot(sub)).toBe(repo);
  });
});
