import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../scripts/post-compact.mjs', import.meta.url));

describe('PostCompact entrypoint', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'omc-post-compact-'));
  });

  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  function run(input: string) {
    const result = spawnSync(process.execPath, [script], {
      cwd, input, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, HOME: cwd, USERPROFILE: cwd, CLAUDE_CONFIG_DIR: join(cwd, '.claude') },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    // Claude Code treats PostCompact stdout as hook output; the script must keep it empty.
    expect(result.stdout).toBe('');
    return result.stderr;
  }

  it('accepts a PostCompact payload with a summary and prints nothing to stdout', () => {
    const stderr = run(JSON.stringify({
      session_id: 'compact-test', cwd, trigger: 'auto', hook_event_name: 'PostCompact', compact_summary: 'summary text',
    }));
    expect(stderr).not.toContain('[post-compact] Error:');
  });

  it('reports malformed input only on stderr and exits successfully', () => {
    expect(run('{')).toMatch(/\[post-compact\] Error: .+/);
  });
});
