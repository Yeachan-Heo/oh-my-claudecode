import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const runCjs = require('../../scripts/run.cjs');

describe('run.cjs hook timeout lookup matches each extra argument as a whole token', () => {
  let root: string;
  let toolPath: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'run-cjs-arg-token-'));
    mkdirSync(join(root, 'hooks'));
    mkdirSync(join(root, 'scripts'));
    toolPath = join(root, 'scripts', 'tool.mjs');
    writeFileSync(toolPath, '');
    const command = (mode: string) => `node ${toolPath} --mode ${mode}`;
    writeFileSync(join(root, 'hooks', 'hooks.json'), JSON.stringify({
      hooks: {
        PreToolUse: [{
          matcher: '*',
          hooks: [
            { type: 'command', command: command('safer'), timeout: 10 },
            { type: 'command', command: command('safe'), timeout: 3 },
          ],
        }],
      },
    }));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('an argument that is only a prefix of a longer argument does not select that entry', () => {
    expect(runCjs.resolveHookTimeoutMs(toolPath, ['--mode', 'safe']))
      .toEqual({ event: 'PreToolUse', timeoutMs: 3000 });
  });

  it('an argument equal to a whole token still selects its own entry', () => {
    expect(runCjs.resolveHookTimeoutMs(toolPath, ['--mode', 'safer']))
      .toEqual({ event: 'PreToolUse', timeoutMs: 10000 });
  });
});
