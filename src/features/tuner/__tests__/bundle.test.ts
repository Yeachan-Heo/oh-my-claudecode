import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sandbox, type Sandbox } from './helpers.js';

// The CLI bundle that bin/oh-my-claudecode.js loads. scripts/build-cli.mjs writes it, so this test needs a build first.
const BUNDLE = fileURLToPath(new URL('../../../../bridge/cli.cjs', import.meta.url));

let box: Sandbox & { restore: () => void };

beforeEach(() => {
  box = sandbox();
});

afterEach(() => {
  box.restore();
});

describe('bundled CLI', () => {
  it('loads the tuner module from the bundle and answers `tune status`', () => {
    const out = execFileSync(process.execPath, [BUNDLE, 'tune', 'status'], { cwd: box.project, encoding: 'utf8' });

    expect(out).toContain('tuner: off');
  });
});
