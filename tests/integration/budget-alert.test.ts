import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const root = process.cwd();
const script = join(root, 'scripts', 'budget-alert.mjs');
const fixtures: string[] = [];

afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

// Two sessions of 600 tokens each, written a few minutes ago.
function makeProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-budget-alert-'));
  fixtures.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  mkdirSync(join(dir, '.omc', 'usage'), { recursive: true });
  const ts = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  for (const session of ['s1', 's2']) {
    const row = { ts, id: `m-${session}`, agent: 'main', model: 'm-x', input: 600, output: 0, cacheCreation: 0, cacheRead: 0 };
    writeFileSync(join(dir, '.omc', 'usage', `${session}.jsonl`), `${JSON.stringify(row)}\n`);
  }
  return dir;
}

function runAlert(cwd: string, env: Record<string, string>): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [script], { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
  });
}

describe('budget-alert hook (SessionStart)', () => {
  it('warns once with the summed tokens when the 24 h limit is exceeded', async () => {
    const dir = makeProject();
    const result = await runAlert(dir, { OMC_SPEND_ALERT_TOKENS_24H: '1000' });
    expect(result.code).toBe(0);
    const lines = result.stdout.trim().split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).systemMessage).toContain('1200');
  });

  it('stays silent below the limit', async () => {
    const dir = makeProject();
    const result = await runAlert(dir, { OMC_SPEND_ALERT_TOKENS_24H: '2000' });
    expect(result.stdout.trim()).toBe('');
  });

  it('stays silent when no limit is set', async () => {
    const dir = makeProject();
    const result = await runAlert(dir, {});
    expect(result.stdout.trim()).toBe('');
  });
});
