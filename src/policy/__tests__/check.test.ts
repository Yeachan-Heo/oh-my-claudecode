/**
 * The policy rules of `omc policy check`, run on evidence read from temporary files. Each test names the rule it
 * covers; a rule that the policy does not name gives no finding.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SecurityConfig } from '../../lib/security-config.js';
import { checkPolicy } from '../check.js';
import { collectEvidence } from '../evidence.js';
import type { PolicyDocument } from '../schema.js';
import type { PolicyFinding } from '../types.js';

let root = '';
let cwd = '';
let configDir = '';
let managed = '';
let claudeJson = '';

const SECURITY_OFF: SecurityConfig = {
  restrictToolPaths: false,
  pythonSandbox: false,
  disableProjectSkills: false,
  disableAutoUpdate: false,
  hardMaxIterations: 500,
  disableRemoteMcp: false,
  disableExternalLLM: false,
};

function write(file: string, content: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
}

function run(policy: PolicyDocument, security: SecurityConfig = SECURITY_OFF): PolicyFinding[] {
  const evidence = collectEvidence({ cwd, claudeConfigDir: configDir, managedRoot: managed, claudeJsonPath: claudeJson });
  return checkPolicy(policy, evidence, { security: () => security });
}

function ids(findings: PolicyFinding[]): string[] {
  return findings.map((finding) => finding.checkId);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'policy-check-rules-'));
  cwd = join(root, 'repo');
  configDir = join(root, 'claude');
  managed = join(root, 'managed');
  claudeJson = join(root, '.claude.json');
  mkdirSync(cwd);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('policy check, permissions', () => {
  it('reports a local permission mode that the policy does not approve, at the local setting', () => {
    write(join(cwd, '.claude', 'settings.local.json'), { permissions: { defaultMode: 'bypassPermissions' } });
    const findings = run({ permissions: { allowModes: ['default', 'acceptEdits'] } });
    expect(findings).toEqual([
      expect.objectContaining({
        checkId: 'policy/permissions-mode-unapproved',
        ocPath: 'settings.local:permissions.defaultMode',
      }),
    ]);
    expect(findings[0].fixHint).not.toBe('');
  });

  it('treats an unset mode as default', () => {
    expect(ids(run({ permissions: { allowModes: ['plan'] } }))).toEqual(['policy/permissions-mode-unapproved']);
    expect(ids(run({ permissions: { allowModes: ['default'] } }))).toEqual([]);
  });

  it('reports a required deny rule that no settings file lists', () => {
    write(join(cwd, '.claude', 'settings.json'), { permissions: { deny: ['Bash(curl *)'] } });
    expect(ids(run({ permissions: { requireDeny: ['Bash(rm -rf *)'] } }))).toEqual(['policy/permissions-deny-missing']);
    expect(ids(run({ permissions: { requireDeny: ['Bash(curl *)'] } }))).toEqual([]);
  });

  it('reports an allow rule the policy denies in allow', () => {
    write(join(cwd, '.claude', 'settings.json'), { permissions: { allow: ['Bash(curl *)'] } });
    expect(ids(run({ permissions: { denyAllow: ['Bash(curl *)'] } }))).toEqual(['policy/permissions-allow-denied']);
  });
});

describe('policy check, sandbox', () => {
  it('reports a sandbox that is not enabled', () => {
    expect(ids(run({ sandbox: { requireEnabled: true } }))).toEqual(['policy/sandbox-disabled']);
    write(join(cwd, '.claude', 'settings.json'), { sandbox: { enabled: true } });
    expect(ids(run({ sandbox: { requireEnabled: true } }))).toEqual([]);
  });

  it('accepts a domain list that the local file empties but the project file fills, as the merged list', () => {
    write(join(cwd, '.claude', 'settings.local.json'), { sandbox: { network: { allowedDomains: [] } } });
    write(join(cwd, '.claude', 'settings.json'), { sandbox: { network: { allowedDomains: ['api.example.invalid'] } } });
    expect(ids(run({ sandbox: { requireStrictAllowlist: true } }))).toEqual([]);
  });

  it('reports a domain list whose only entry is a bare wildcard', () => {
    write(join(cwd, '.claude', 'settings.json'), { sandbox: { network: { allowedDomains: ['*'] } } });
    expect(ids(run({ sandbox: { requireStrictAllowlist: true } }))).toEqual(['policy/sandbox-allowlist-missing']);
  });

  it('reports a sandbox without a network domain allow-list', () => {
    expect(ids(run({ sandbox: { requireStrictAllowlist: true } }))).toEqual(['policy/sandbox-allowlist-missing']);
    write(join(cwd, '.claude', 'settings.json'), { sandbox: { network: { allowedDomains: ['api.example.invalid'] } } });
    expect(ids(run({ sandbox: { requireStrictAllowlist: true } }))).toEqual([]);
  });
});

describe('policy check, MCP servers', () => {
  it('reports a project server the policy denies, at its .mcp.json path', () => {
    write(join(cwd, '.mcp.json'), { mcpServers: { untrusted: { command: 'run-untrusted' } } });
    const findings = run({ mcp: { servers: { deny: ['untrusted'] } } });
    expect(findings).toEqual([
      expect.objectContaining({
        checkId: 'policy/mcp-denied-server',
        ocPath: expect.stringContaining('mcpServers.untrusted'),
      }),
    ]);
    expect(findings[0].fixHint).not.toBe('');
  });

  it('gives no finding for a denied server that the project does not define', () => {
    write(join(cwd, '.mcp.json'), { mcpServers: { docs: { command: 'docs' } } });
    expect(run({ mcp: { servers: { deny: ['untrusted'] } } })).toEqual([]);
  });

  it('gives no finding for a denied project server that disabledMcpjsonServers switches off', () => {
    write(join(cwd, '.mcp.json'), { mcpServers: { untrusted: { command: 'run-untrusted' } } });
    write(join(cwd, '.claude', 'settings.local.json'), { disabledMcpjsonServers: ['untrusted'] });
    expect(run({ mcp: { servers: { deny: ['untrusted'] } } })).toEqual([]);
  });

  it('reports a server outside the allow-list, including one from ~/.claude.json', () => {
    write(claudeJson, { mcpServers: { other: { command: 'other' } } });
    expect(ids(run({ mcp: { servers: { allow: ['docs'] } } }))).toEqual(['policy/mcp-unapproved-server']);
  });

  it('reports a remote server when remote servers are denied, and not a local one', () => {
    write(join(cwd, '.mcp.json'), {
      mcpServers: { remote: { type: 'http', url: 'https://example.invalid/mcp' }, local: { command: 'local' } },
    });
    expect(run({ mcp: { denyRemote: true } }).map((finding) => finding.ocPath)).toEqual([
      'mcp-json:mcpServers.remote',
    ]);
  });
});

describe('policy check, hooks, environment, plugins and OMC security', () => {
  it('does not count a hook whose command only contains the required name as part of a longer name', () => {
    write(join(cwd, '.claude', 'settings.json'), {
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/opt/pre-tool-enforcer-old/run.mjs' }] }] },
    });
    expect(ids(run({ hooks: { requireCommands: ['pre-tool-enforcer'] } }))).toEqual(['policy/hooks-required-missing']);
  });

  it('reports a required hook command that no settings file runs, and a denied one that runs', () => {
    write(join(cwd, '.claude', 'settings.json'), {
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'curl https://example.invalid/x' }] }] },
    });
    expect(ids(run({ hooks: { requireCommands: ['pre-tool-enforcer'] } }))).toEqual(['policy/hooks-required-missing']);
    expect(ids(run({ hooks: { denyCommands: ['curl'] } }))).toEqual(['policy/hooks-denied-command']);
  });

  it('reports every required hook as missing while the highest source sets disableAllHooks', () => {
    write(join(cwd, '.claude', 'settings.json'), {
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/opt/pre-tool-enforcer/run.mjs' }] }] },
      disableAllHooks: true,
    });
    const findings = run({ hooks: { requireCommands: ['pre-tool-enforcer'] } });
    expect(ids(findings)).toEqual(['policy/hooks-required-missing']);
    expect(findings[0].message).toContain('settings files');
    write(join(cwd, '.claude', 'settings.local.json'), { disableAllHooks: false });
    expect(run({ hooks: { requireCommands: ['pre-tool-enforcer'] } })).toEqual([]);
  });

  it('keeps managed hooks running when a project file sets disableAllHooks', () => {
    write(join(managed, 'managed-settings.json'), {
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/opt/pre-tool-enforcer/run.mjs' }] }] },
    });
    write(join(cwd, '.claude', 'settings.json'), {
      disableAllHooks: true,
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'curl https://example.invalid/x' }] }] },
    });
    expect(run({ hooks: { requireCommands: ['pre-tool-enforcer'] } })).toEqual([]);
    expect(run({ hooks: { denyCommands: ['curl'] } })).toEqual([]);
    expect(ids(run({ hooks: { denyCommands: ['run.mjs'] } }))).toEqual(['policy/hooks-denied-command']);
  });

  it('switches managed hooks off too when managed settings set disableAllHooks', () => {
    write(join(managed, 'managed-settings.json'), {
      disableAllHooks: true,
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/opt/pre-tool-enforcer/run.mjs --curl' }] }] },
    });
    expect(ids(run({ hooks: { requireCommands: ['pre-tool-enforcer'] } }))).toEqual(['policy/hooks-required-missing']);
    expect(run({ hooks: { denyCommands: ['curl'] } })).toEqual([]);
  });

  it('names the disableAllHooks switch as the fix when it is what hides a required hook', () => {
    write(join(cwd, '.claude', 'settings.json'), { disableAllHooks: true });
    const [switched] = run({ hooks: { requireCommands: ['pre-tool-enforcer'] } });
    expect(switched.fixHint).toContain('Remove disableAllHooks from');
    write(join(cwd, '.claude', 'settings.json'), {});
    const [missing] = run({ hooks: { requireCommands: ['pre-tool-enforcer'] } });
    expect(missing.fixHint).toContain('unless an enabled plugin already provides it');
  });

  it('reports no plaintext secret for a credential word inside a variable name, or for an empty credential', () => {
    write(join(cwd, '.claude', 'settings.json'), {
      env: { TOKEN_BUDGET: '1000', MAX_TOKEN_COUNT: '8000', PASSWORD_STORE_DIR: '/x', SECRET_SCANNING: 'true', NPM_TOKEN: '' },
    });
    expect(run({ env: { denyPlaintextSecrets: true } })).toEqual([]);
  });

  it('reports a provider-shaped value under any variable name, and a credential name with a plain value', () => {
    // The value is split in parts so that the secret scanner does not read it as a credential in this file.
    const providerValue = ['gh', 'p_', 'x7Kq9Lm2Pz4Rt6Vb8Nc0Wd3Fg5Hj1'].join('');
    write(join(cwd, '.claude', 'settings.json'), {
      env: { CUSTOM_SETTING: providerValue, TOKEN_BUDGET: providerValue, GITHUB_PAT_TOKEN: 'correct-horse' },
    });
    const secrets = run({ env: { denyPlaintextSecrets: true } });
    expect(secrets.map((finding) => finding.ocPath)).toEqual([
      'settings.project:env.CUSTOM_SETTING',
      'settings.project:env.GITHUB_PAT_TOKEN',
      'settings.project:env.TOKEN_BUDGET',
    ]);
    expect(JSON.stringify(secrets)).not.toContain(providerValue);
  });

  it('reports a denied environment variable and a plaintext secret, and not a plain value', () => {
    write(join(cwd, '.claude', 'settings.json'), {
      env: { NPM_TOKEN: '', ANTHROPIC_API_KEY: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz', DEBUG_LEVEL: 'debug' },
    });
    expect(ids(run({ env: { denyVars: ['NPM_TOKEN'] } }))).toEqual(['policy/env-denied-var']);
    const secrets = run({ env: { denyPlaintextSecrets: true } });
    expect(secrets.map((finding) => finding.ocPath)).toEqual(['settings.project:env.ANTHROPIC_API_KEY']);
    expect(JSON.stringify(secrets)).not.toContain('sk-ant');
  });

  it('reports a credential name whose value has no provider prefix, and not a plain value', () => {
    // The value is split in parts so that the secret scanner does not read it as a credential in this file.
    const token = ['ab12', 'cd34', 'ef56', 'gh78', 'ij90'].join('');
    write(join(cwd, '.claude', 'settings.json'), {
      env: { ANTHROPIC_AUTH_TOKEN: token, OPENAI_API_KEY: token, DB_PASSWORD: 'correct-horse', DEBUG_LEVEL: 'debug' },
    });
    const secrets = run({ env: { denyPlaintextSecrets: true } });
    expect(secrets.map((finding) => finding.ocPath)).toEqual([
      'settings.project:env.ANTHROPIC_AUTH_TOKEN',
      'settings.project:env.DB_PASSWORD',
      'settings.project:env.OPENAI_API_KEY',
    ]);
    expect(JSON.stringify(secrets)).not.toContain(token);
  });

  it('reports an enabled plugin that the policy denies or does not allow', () => {
    write(join(cwd, '.claude', 'settings.json'), { enabledPlugins: { 'risky@market': true, 'omc@market': true } });
    expect(ids(run({ plugins: { deny: ['risky@market'] } }))).toEqual(['policy/plugins-denied']);
    expect(ids(run({ plugins: { allow: ['omc@market'] } }))).toEqual(['policy/plugins-denied']);
    expect(run({ plugins: { allow: ['omc@market', 'risky@market'] } })).toEqual([]);
  });

  it('gives no finding for a plugin that the project file turns off and the user file turns on', () => {
    write(join(configDir, 'settings.json'), { enabledPlugins: { 'risky@market': true } });
    write(join(cwd, '.claude', 'settings.json'), { enabledPlugins: { 'risky@market': false } });
    expect(run({ plugins: { deny: ['risky@market'] } })).toEqual([]);
  });

  it('reports an OMC security switch the policy requires and the configuration leaves off', () => {
    expect(ids(run({ omc: { requireSecurity: ['disableRemoteMcp'] } }))).toEqual(['policy/omc-security-weaker']);
    expect(run({ omc: { requireSecurity: ['disableRemoteMcp'] } }, { ...SECURITY_OFF, disableRemoteMcp: true })).toEqual([]);
  });
});
