/**
 * `omc <word>` with a word one typo away from a command name prints a suggestion and does not start Claude.
 * The CLI runs from source through tsx, and the fake claude on PATH records that it ran.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { editDistance, suggestCommand } from '../command-typo.js';

const CLI_ENTRY = fileURLToPath(new URL('../index.ts', import.meta.url));
// The CLI runs from the repository root, where `tsx` resolves.
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

describe('editDistance', () => {
  it('counts an insertion, a deletion, a substitution and an adjacent swap as one edit each', () => {
    expect(editDistance('updat', 'update')).toBe(1);
    expect(editDistance('updates', 'update')).toBe(1);
    expect(editDistance('updete', 'update')).toBe(1);
    expect(editDistance('udpate', 'update')).toBe(1);
    expect(editDistance('team', 'team')).toBe(0);
  });
});

describe('suggestCommand', () => {
  const NAMES = ['update', 'team'];

  it('suggests the command one edit away, by a swap of two adjacent characters', () => {
    expect(suggestCommand(['udpate'], NAMES)).toBe('update');
  });

  it('suggests the command one edit away from a short word', () => {
    expect(suggestCommand(['tema'], NAMES)).toBe('team');
  });

  it('suggests a command for a word equal to it except for case', () => {
    expect(suggestCommand(['Update'], NAMES)).toBe('update');
  });

  it('breaks a tie between equally close commands by the alphabet', () => {
    expect(suggestCommand(['tem'], ['ten', 'tea'])).toBe('tea');
  });

  it('suggests nothing for a short word two edits away', () => {
    expect(suggestCommand(['test'], ['team'])).toBeNull();
    expect(suggestCommand(['hello'], ['help'])).toBeNull();
  });

  it('suggests nothing for a word that is `un` followed by a command name', () => {
    expect(suggestCommand(['uninstall'], ['install'])).toBeNull();
    expect(suggestCommand(['uninstall'], ['install', 'update'])).toBeNull();
  });

  it('suggests nothing for several words, a flag, or a word that is not close to any command', () => {
    expect(suggestCommand(['fix', 'login'], NAMES)).toBeNull();
    expect(suggestCommand(['--resume'], NAMES)).toBeNull();
    expect(suggestCommand(['refactor'], NAMES)).toBeNull();
  });

  it('suggests nothing for a word with a non-ASCII letter or a leading digit', () => {
    expect(suggestCommand(['ūpdate'], NAMES)).toBeNull();
    expect(suggestCommand(['1team'], NAMES)).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('omc <word> on the command line', () => {
  let root: string;
  let bin: string;
  let marker: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-command-typo-'));
    bin = join(root, 'bin');
    marker = join(root, 'claude-ran.txt');
    mkdirSync(bin);
    // The fake claude records its arguments to CLAUDE_MARKER. A run that does not start claude leaves no marker.
    const claude = join(bin, 'claude');
    writeFileSync(claude, '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$CLAUDE_MARKER"\n');
    chmodSync(claude, 0o755);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // PATH holds only the fake claude, so no tmux or other host multiplexer is used.
  function runOmc(args: string[]): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync(process.execPath, ['--import', 'tsx', CLI_ENTRY, ...args], {
      cwd: REPO_ROOT,
      env: {
        HOME: root,
        XDG_STATE_HOME: join(root, 'state'),
        CLAUDE_CONFIG_DIR: join(root, 'claude'),
        CLAUDE_MARKER: marker,
        NODE_NO_WARNINGS: '1',
        PATH: bin,
      },
      encoding: 'utf-8',
      timeout: 120_000,
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  it('omc udpate exits 1 with the suggestion and does not start claude', () => {
    const { status, stderr } = runOmc(['udpate']);
    expect(status).toBe(1);
    expect(stderr).toContain("Did you mean 'omc update'?");
    expect(stderr).toContain('To start Claude with this word as the prompt, run: omc launch udpate');
    expect(existsSync(marker)).toBe(false);
  }, 180_000);

  it('omc into starts claude with the word, since no visible command is one edit away', () => {
    const { stderr } = runOmc(['into']);
    expect(stderr).not.toContain('Did you mean');
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(marker, 'utf-8')).toContain('into');
  }, 180_000);

  it('omc launch udpate starts claude with the word and prints no suggestion', () => {
    const { stderr } = runOmc(['launch', 'udpate']);
    expect(stderr).not.toContain('Did you mean');
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(marker, 'utf-8')).toContain('udpate');
  }, 180_000);

  it('omc with several words starts claude with them, as before', () => {
    runOmc(['fix', 'login']);
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(marker, 'utf-8')).toContain('login');
  }, 180_000);
});
