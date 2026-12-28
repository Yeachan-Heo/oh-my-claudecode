import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { readClaudeAgents } from '../../../scripts/lib/jev-pool.mjs';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

// A stand-in for `claude agents --json`: prints the file named by FAKE_AGENTS_OUTPUT and exits with FAKE_AGENTS_EXIT.
function fakeClaude(output: string, exitCode = 0): { argv: string[]; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), 'coordinator-agents-'));
  dirs.push(dir);
  const script = join(dir, 'claude.cjs');
  writeFileSync(script, "process.stdout.write(require('node:fs').readFileSync(process.env.FAKE_AGENTS_OUTPUT, 'utf8'));\nprocess.exit(Number(process.env.FAKE_AGENTS_EXIT || 0));\n");
  chmodSync(script, 0o755);
  const outFile = join(dir, 'agents.txt');
  writeFileSync(outFile, output);
  return {
    argv: [process.execPath, script, 'agents', '--json'],
    env: { ...process.env, FAKE_AGENTS_OUTPUT: outFile, FAKE_AGENTS_EXIT: String(exitCode) },
  };
}

const sessionA = { id: '7c5dcf5d', sessionId: '7c5dcf5d-1111-4222-8333-444455556666', name: 'alpha', state: 'done', status: 'idle' };
const sessionB = { id: 'a1b2c3d4', name: 'beta', state: 'working', status: 'busy' };

describe('readClaudeAgents', () => {
  it('reads the three output shapes of claude agents --json into the same two rows', () => {
    for (const output of [[sessionA, sessionB], { agents: [sessionA, sessionB] }, { sessions: [sessionA, sessionB] }]) {
      const fake = fakeClaude(JSON.stringify(output));
      const read = readClaudeAgents({ argv: fake.argv, env: fake.env });
      expect(read).toEqual({ agents: [sessionA, sessionB] });
    }
  });

  it('reports a read error instead of rows for a non-zero exit, a non-JSON output and an unknown shape', () => {
    expect(readClaudeAgents({ ...fakeClaude('[]', 3) })).toEqual({ error: 'exit 3' });
    expect(readClaudeAgents({ ...fakeClaude('not json') })).toEqual({ error: 'not JSON' });
    expect(readClaudeAgents({ ...fakeClaude('{"other":1}') })).toEqual({ error: 'unknown output format' });
  });

  it('reports a missing command as a read error with its code', () => {
    const read = readClaudeAgents({ argv: ['no-such-command-for-coordinator-test'], env: process.env });
    expect(read).toHaveProperty('error');
    expect(String((read as { error: string }).error)).toContain('ENOENT');
  });
});
