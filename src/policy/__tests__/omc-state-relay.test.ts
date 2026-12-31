/**
 * Reply ingress of a relay-only daemon: reply listening is off in the configuration, but the relay inbound still runs, so
 * the policy must see the relay as a reply input. The configuration is a temporary directory, never the real one.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SecurityConfig } from '../../lib/security-config.js';
import { checkPolicy } from '../check.js';
import type { PolicyEvidence } from '../evidence.js';
import { defaultOmcState } from '../omc-state.js';
import type { PolicyDocument } from '../schema.js';
import type { PolicyFinding } from '../types.js';

const SECURITY_OFF: SecurityConfig = {
  restrictToolPaths: false,
  pythonSandbox: false,
  disableProjectSkills: false,
  disableAutoUpdate: false,
  hardMaxIterations: 500,
  disableRemoteMcp: false,
  disableExternalLLM: false,
};

const ENV_NAMES = ['CLAUDE_CONFIG_DIR', 'OMC_CLAUDE_CONFIG_DIR', 'OMC_RELAY', 'OMC_REPLY_ENABLED'] as const;

/** Reply listening is off in the file (no `reply.enabled`), and the relay connector is configured. */
const RELAY_CONFIG = { notifications: { enabled: true, adapters: { relay: { url: 'https://relay.example.test' } } } };

const ALLOW_SLACK_ONLY: PolicyDocument = { ingress: { reply: { allowPlatforms: ['slack-bot'] } } };

let root: string;
const saved: Record<string, string | undefined> = {};

function run(policy: PolicyDocument): PolicyFinding[] {
  const evidence: PolicyEvidence = { cwd: root, settings: [], mcpServers: [] };
  return checkPolicy(policy, evidence, { security: () => SECURITY_OFF, omc: defaultOmcState(root) });
}

beforeEach(() => {
  for (const name of ENV_NAMES) saved[name] = process.env[name];
  root = mkdtempSync(join(tmpdir(), 'omc-state-relay-'));
  writeFileSync(join(root, '.omc-config.json'), JSON.stringify(RELAY_CONFIG));
  process.env.CLAUDE_CONFIG_DIR = root;
  delete process.env.OMC_CLAUDE_CONFIG_DIR;
  delete process.env.OMC_REPLY_ENABLED;
  process.env.OMC_RELAY = '1';
});

afterEach(() => {
  for (const name of ENV_NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  rmSync(root, { recursive: true, force: true });
});

describe('omc state, reply inputs of a relay-only daemon', () => {
  it('reports the relay as the reply input when reply listening is off and the relay runs', () => {
    expect(defaultOmcState(root).reply()).toEqual({
      platforms: [],
      adapters: ['relay'],
      authorizedDiscordUserIds: [],
      authorizedSlackUserIds: [],
    });
  });

  it('gives a violation for the relay when the policy allows only Slack and the relay runs', () => {
    const findings = run(ALLOW_SLACK_ONLY);
    expect(findings).toEqual([
      expect.objectContaining({
        checkId: 'policy/ingress-reply-platform-disallowed',
        ocPath: 'notifications.reply.platforms',
        message: expect.stringContaining('"relay"'),
      }),
    ]);
  });

  it('gives no finding when the relay is not configured', () => {
    delete process.env.OMC_RELAY;
    expect(defaultOmcState(root).reply()).toBeNull();
    expect(run(ALLOW_SLACK_ONLY)).toEqual([]);
  });

  it('gives no finding when the daemon is switched off, relay included', () => {
    process.env.OMC_REPLY_ENABLED = 'false';
    expect(defaultOmcState(root).reply()).toBeNull();
    expect(run(ALLOW_SLACK_ONLY)).toEqual([]);
  });

  it('reports the relay as unobservable under requireAuthorizedUsers, since OMC keeps no relay user list', () => {
    const findings = run({ ingress: { reply: { requireAuthorizedUsers: true } } });
    expect(findings.map((finding) => finding.checkId)).toEqual(['policy/omc-state-unobservable']);
  });
});
