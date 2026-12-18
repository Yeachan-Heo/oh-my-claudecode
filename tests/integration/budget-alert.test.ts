import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { spendAlertMessage } from '../../scripts/lib/spend-alert.mjs';

const root = process.cwd();
const sessionStart = join(root, 'scripts', 'session-start.mjs');
const fixtures: string[] = [];

afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

// A project with two sessions of 600 tokens each, written a few minutes ago. Returns the project directory.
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

describe('spend alert over the usage ledger', () => {
  it('names the window over its limit with the summed tokens', () => {
    const dir = makeProject();
    const message = spendAlertMessage(join(dir, '.omc'), Date.now(), { OMC_SPEND_ALERT_TOKENS_24H: '1000' });
    expect(message).toContain('1200 tokens in the last 24 h (limit 1000)');
  });

  it('stays silent below the limit', () => {
    const dir = makeProject();
    expect(spendAlertMessage(join(dir, '.omc'), Date.now(), { OMC_SPEND_ALERT_TOKENS_24H: '2000' })).toBeNull();
  });

  it('stays silent when no limit is set or the limit is not positive', () => {
    const dir = makeProject();
    expect(spendAlertMessage(join(dir, '.omc'), Date.now(), {})).toBeNull();
    expect(spendAlertMessage(join(dir, '.omc'), Date.now(), { OMC_SPEND_ALERT_TOKENS_24H: '0' })).toBeNull();
  });
});

describe('spend alert at session start', () => {
  it('shows the alert as the systemMessage of session-start.mjs', () => {
    const dir = makeProject();
    const home = join(dir, 'home');
    const output = execFileSync(process.execPath, [sessionStart], {
      input: JSON.stringify({ cwd: dir, session_id: 's-alert', source: 'startup' }),
      encoding: 'utf-8',
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        // config-dir.mjs prefers CLAUDE_CONFIG_DIR over HOME; keep the test out of the developer's config directory.
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        OMC_UPDATE_REGISTRY_BASE: 'http://127.0.0.1:9',
        OMC_SPEND_ALERT_TOKENS_24H: '1000',
      },
      timeout: 15000,
    });
    const lines = output.trim().split('\n');
    const result = JSON.parse(lines[lines.length - 1]) as { systemMessage?: string };
    expect(result.systemMessage).toContain('1200 tokens in the last 24 h');
  });
});
