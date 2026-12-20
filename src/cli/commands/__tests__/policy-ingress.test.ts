/**
 * `omc policy check` against the reply configuration that OMC reads (notifications.reply, OMC_REPLY_SLACK_USER_IDS).
 * The configuration directory is a temporary one, set before the modules are loaded, because OMC reads it at load.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let root = '';
let savedEnv: NodeJS.ProcessEnv = {};
let logged: string[] = [];

function evidence() {
  return { claudeConfigDir: join(root, 'claude'), managedRoot: join(root, 'managed'), claudeJsonPath: join(root, '.claude.json') };
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'policy-ingress-'));
  savedEnv = { ...process.env };
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  delete process.env.OMC_REPLY_SLACK_USER_IDS;
  delete process.env.OMC_REPLY_ENABLED;
  delete process.env.OMC_REPLY_DISCORD_USER_IDS;

  mkdirSync(join(root, 'claude'), { recursive: true });
  writeFileSync(
    join(root, 'claude', '.omc-config.json'),
    JSON.stringify({
      notifications: {
        enabled: true,
        'slack-bot': { enabled: true, botToken: 'xoxb-test-token', channelId: 'C12345678' },
        reply: { enabled: true },
      },
    }),
  );
  mkdirSync(join(root, 'repo', '.omc'), { recursive: true });
  writeFileSync(join(root, 'repo', '.omc', 'policy.jsonc'), '{ "ingress": { "reply": { "requireAuthorizedUsers": true } } }');

  logged = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.resetModules();
});

afterEach(() => {
  process.env = savedEnv;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('omc policy check, reply ingress from the OMC configuration', () => {
  it('exits 1 with the open Slack reply platform when no Slack user is authorized', async () => {
    const { policyCheckCommand } = await import('../policy.js');
    const code = policyCheckCommand({ cwd: join(root, 'repo'), json: true, evidence: evidence() });
    expect(code).toBe(1);
    const report = JSON.parse(logged.join('\n'));
    expect(report.findings).toEqual([
      expect.objectContaining({
        checkId: 'policy/ingress-reply-open',
        ocPath: 'notifications.reply.authorizedSlackUserIds',
      }),
    ]);
  });

  it('exits 0 once one Slack user is authorized in the environment', async () => {
    process.env.OMC_REPLY_SLACK_USER_IDS = 'U12345678';
    const { policyCheckCommand } = await import('../policy.js');
    expect(policyCheckCommand({ cwd: join(root, 'repo'), json: true, evidence: evidence() })).toBe(0);
  });
});
