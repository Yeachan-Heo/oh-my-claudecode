import { execFileSync } from 'child_process';
import { join } from 'path';
import { describe, it } from 'vitest';

const root = process.cwd();
const generator = join(root, 'scripts', 'generate-prompt-projections.mjs');

describe('prompt projections verify through the build script', () => {
  it('CLAUDE.md and .github/CLAUDE.md match docs/CLAUDE.md and the bridge coordinator', () => {
    try {
      execFileSync(process.execPath, [generator, '--verify'], {
        cwd: root,
        stdio: 'pipe',
      });
    } catch (error) {
      const stderr = (error as { stderr?: Buffer }).stderr?.toString() ?? String(error);
      throw new Error(`prompt projections are stale:\n${stderr}`);
    }
  });
});
