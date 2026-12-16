import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../scripts/pre-compact.mjs', import.meta.url));

describe('PreCompact entrypoint', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'omc-pre-compact-'));
  });

  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  function run(input: string) {
    const result = spawnSync(process.execPath, [script], {
      cwd, input, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, HOME: cwd, USERPROFILE: cwd, CLAUDE_CONFIG_DIR: join(cwd, '.claude') },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('');
    return result.stderr;
  }

  it('writes a checkpoint without emitting compaction instructions', () => {
    const stderr = run(JSON.stringify({ cwd, trigger: 'manual', session_id: 'compact-test' }));
    expect(stderr).not.toContain('[pre-compact] Error:');
    const dir = join(cwd, '.omc', 'state', 'checkpoints');
    const files = readdirSync(dir).filter(name => /^checkpoint-.*\.json$/.test(name));
    expect(files).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, files[0]), 'utf8'))).toMatchObject({ trigger: 'manual' });
  });

  it('reports malformed input only on stderr and exits successfully', () => {
    expect(run('{')).toMatch(/\[pre-compact\] Error: .+/);
  });
});
