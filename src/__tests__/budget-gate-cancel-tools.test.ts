import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const root = process.cwd();
const script = join(root, 'scripts', 'budget-gate.mjs');
const SESSION = 'sess-cancel-tools-1';
const fixtures: string[] = [];
// An empty Claude config dir, so a developer's own settings never reach these runs.
const claudeConfig = mkdtempSync(join(tmpdir(), 'omc-cancel-tools-config-'));
fixtures.push(claudeConfig);

afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

// A git repo with an active ralph run and a transcript that spent 1200 input tokens, over the 1000-token run limit.
function exhaustedRun(): { dir: string; transcript: string } {
  const dir = mkdtempSync(join(tmpdir(), 'omc-cancel-tools-'));
  fixtures.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  const statePath = join(dir, '.omc', 'state', 'ralph-state.json');
  mkdirSync(join(statePath, '..'), { recursive: true });
  writeFileSync(statePath, JSON.stringify({ active: true, started_at: '2026-12-01T00:00:00.000Z', updated_at: new Date().toISOString() }));
  const transcript = join(dir, 'transcript.jsonl');
  writeFileSync(transcript, `${JSON.stringify({
    type: 'assistant',
    timestamp: '2026-12-18T10:00:00.000Z',
    message: { id: 'msg-0', model: 'm-x', usage: { input_tokens: 1200, output_tokens: 0 } },
  })}\n`);
  return { dir, transcript };
}

// Runs the gate for one tool call; an empty stdout means the call passes.
function gate(run: { dir: string; transcript: string }, tool_name: string, tool_input: Record<string, unknown>): string {
  const payload = { cwd: run.dir, session_id: SESSION, transcript_path: run.transcript, tool_name, tool_input };
  const out = spawnSync(process.execPath, [script], {
    input: JSON.stringify(payload),
    env: { ...process.env, CLAUDE_CONFIG_DIR: claudeConfig, OMC_BUDGET_ENFORCE: 'hard', OMC_RUN_BUDGET_TOKENS: '1000' },
    encoding: 'utf8',
  });
  return out.stdout.trim();
}

function denied(stdout: string): boolean {
  return stdout !== '' && JSON.parse(stdout).hookSpecificOutput?.permissionDecision === 'deny';
}

describe('budget-gate at 100%: tools needed to cancel a run and to load them', () => {
  it('lets ToolSearch through so the state tools can be loaded', () => {
    const run = exhaustedRun();
    expect(gate(run, 'ToolSearch', { query: 'select:mcp__omc__state_clear' })).toBe('');
  });

  it('lets the read-only state tools through, with or without a server prefix', () => {
    const run = exhaustedRun();
    for (const name of ['state_read', 'mcp__plugin_omc_t__state_read', 'mcp__plugin_omc_t__state_list_active', 'mcp__plugin_omc_t__state_get_status']) {
      expect(gate(run, name, { mode: 'ralph', session_id: SESSION })).toBe('');
    }
  });

  it('still denies an ordinary tool and a tool whose name only starts like a state read', () => {
    const run = exhaustedRun();
    expect(denied(gate(run, 'Bash', { command: 'ls' }))).toBe(true);
    expect(denied(gate(run, 'mcp__plugin_omc_t__state_read_all', { mode: 'ralph' }))).toBe(true);
  });
});
