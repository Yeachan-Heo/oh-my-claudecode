import { execFileSync } from 'child_process';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const generator = join(root, 'scripts', 'generate-prompt-projections.mjs');

describe('prompt projections verify through the build script', () => {
  it('CLAUDE.md and .github/CLAUDE.md match docs/CLAUDE.md and the bridge coordinator', () => {
    expect(() => execFileSync(process.execPath, [generator, '--verify'], {
      cwd: root,
      stdio: 'pipe',
    })).not.toThrow();
  });
});
