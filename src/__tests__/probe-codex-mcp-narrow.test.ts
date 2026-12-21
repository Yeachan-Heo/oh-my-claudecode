import { spawnSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const PROBE = fileURLToPath(new URL('../../scripts/probe-codex-mcp-narrow.sh', import.meta.url));

// A stand-in for codex: `codex mcp list` prints FAKE_BASE, a call with the override prints FAKE_KEYED, and FAKE_KEY_EXIT
// (when set) makes the override call fail the way an unknown key does.
const FAKE_CODEX = [
  '#!/bin/sh',
  'if [ "$1" = "--version" ]; then echo "codex-cli 0.0.0-test"; exit 0; fi',
  'case "$*" in',
  '  *enabled=false*)',
  '    if [ -n "$FAKE_KEY_EXIT" ]; then echo "error: unknown key"; exit "$FAKE_KEY_EXIT"; fi',
  '    cat "$FAKE_KEYED" ;;',
  '  *) cat "$FAKE_BASE" ;;',
  'esac',
  '',
].join('\n');

const HEADER = 'Name     Command  Args  Status\n';

function verdictOf(stdout: string): string | undefined {
  return /^verdict: (.*)$/m.exec(stdout)?.[1];
}

describe('probe-codex-mcp-narrow.sh verdict', () => {
  let root: string;
  let codexHome: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'probe-codex-mcp-narrow-'));
    codexHome = join(root, 'codex-home');
    mkdirSync(join(root, 'bin'), { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(root, 'bin', 'codex'), FAKE_CODEX);
    chmodSync(join(root, 'bin', 'codex'), 0o755);
    writeFileSync(join(codexHome, 'config.toml'), '[mcp_servers.omc]\ncommand = "omc"\n');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function runProbe(base: string, keyed: string, keyExit = ''): string {
    writeFileSync(join(root, 'base.txt'), base);
    writeFileSync(join(root, 'keyed.txt'), keyed);
    const result = spawnSync('bash', [PROBE], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${join(root, 'bin')}:${process.env.PATH ?? ''}`,
        CODEX_HOME: codexHome,
        FAKE_BASE: join(root, 'base.txt'),
        FAKE_KEYED: join(root, 'keyed.txt'),
        FAKE_KEY_EXIT: keyExit,
      },
    });
    return result.stdout;
  }

  it('is narrowed when the server is enabled without the key and disabled with it', () => {
    const out = runProbe(`${HEADER}omc      omc      mcp   enabled\n`, `${HEADER}omc      omc      mcp   disabled\n`);

    expect(verdictOf(out)).toBe('narrowed');
  });

  it('is not narrowed when only another server whose name starts with this name is disabled', () => {
    const list = `${HEADER}omc      omc      mcp   enabled\nomc-old  omc      mcp   disabled\n`;

    expect(verdictOf(runProbe(list, list))).toBe('not narrowed (server not listed as disabled with the key)');
  });

  it('is not narrowed without a baseline when the server is already disabled before the key', () => {
    const list = `${HEADER}omc      omc      mcp   disabled\n`;

    expect(verdictOf(runProbe(list, list))).toBe(
      'not narrowed (no baseline: server not listed as enabled without the key)',
    );
  });

  it('is not narrowed when codex refuses the key', () => {
    const list = `${HEADER}omc      omc      mcp   enabled\n`;

    expect(verdictOf(runProbe(list, 'error: unknown key\n', '2'))).toBe('not narrowed (codex refused the key)');
  });
});
