/* global setTimeout */
/**
 * Custom tool policies (scripts/lib/tool-policy-custom.mjs) and the unavailable rule for installed packs. A policy file in
 * .omc/tool-policies/ or ~/.omc/tool-policies/ runs only after `omc tool-policy trust` has recorded its SHA-256. A policy that
 * cannot load, or whose file no longer matches its pack's SHA256SUMS, denies the tools it declares under enforce mode.
 * The hook tests run scripts/pre-tool-enforcer.mjs in a child process; the timeout tests call evaluateToolPolicies directly.
 */

import { createHash } from 'crypto';
import process from 'node:process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
import { evaluateToolPolicies } from '../../scripts/lib/tool-policy.mjs';
import { trustPolicyFile } from '../../scripts/lib/tool-policy-custom.mjs';

const HOOK_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const SESSION = 'ses-tool-policy-custom';

const FOO_POLICY = `export default {
  name: 'no-foo',
  description: 'Refuses a Bash command that contains foo.',
  events: ['PreToolUse'],
  tools: ['Bash'],
  fn: ({ toolInput }) => (String(toolInput.command).includes('foo') ? { decision: 'deny', reason: 'foo is refused' } : undefined),
};
`;

const THROW_POLICY = `export default {
  name: 'boom',
  description: 'Throws on every call.',
  events: ['PreToolUse'],
  tools: ['Bash'],
  fn: () => {
    throw new Error('boom');
  },
};
`;

// A pack policy that throws on every call, and loads.
const THROW_GUARD = `export default {
  name: 'guard',
  description: 'Throws on every call.',
  events: ['PreToolUse'],
  tools: ['Bash'],
  fn: () => {
    throw new Error('boom');
  },
};
`;

const SPIN_POLICY = `export default {
  name: 'spin',
  description: 'Never returns.',
  events: ['PreToolUse'],
  tools: ['Bash'],
  fn: () => {
    for (;;) {}
  },
};
`;

const GUARD_OK = `export default {
  name: 'guard',
  description: 'Allows every call.',
  events: ['PreToolUse'],
  tools: ['Bash'],
  fn: () => undefined,
};
`;

const GUARD_BROKEN = `export default { name: 'guard', fn: ( `;

const GUARD_SPIN = `export default {
  name: 'guard',
  description: 'Never returns.',
  events: ['PreToolUse'],
  tools: ['Bash'],
  fn: () => {
    for (;;) {}
  },
};
`;

// A pack policy that refuses every call it is asked about, and declares Read as well as Bash.
const DENY_ANY = `export default {
  name: 'guard',
  description: 'Refuses every call it sees.',
  events: ['PreToolUse'],
  tools: ['Bash', 'Read'],
  fn: () => ({ decision: 'deny', reason: 'guard refuses' }),
};
`;

// A trusted custom policy that returns one decision for every Bash call.
const decisionPolicy = (name, decision) => `export default {
  name: '${name}',
  description: 'Returns ${decision} for every Bash call.',
  events: ['PreToolUse'],
  tools: ['Bash'],
  fn: () => ({ decision: '${decision}', reason: '${name} says ${decision}' }),
};
`;

// A trusted policy that prints to stdout and then refuses every Bash call.
const PRINT_DENY = `export default {
  name: 'printer',
  description: 'Prints, then refuses every Bash call.',
  events: ['PreToolUse'],
  tools: ['Bash'],
  fn: () => {
    console.log('printed-by-policy');
    return { decision: 'deny', reason: 'printer refuses' };
  },
};
`;

const PACK_MANIFEST = {
  name: 'demo',
  version: '1.0.0',
  minOmcVersion: '1.0.0',
  policies: [
    { name: 'guard', file: 'guard.mjs', tools: ['Bash'], category: 'remote', safeUnattended: true, description: 'Guards Bash.' },
  ],
};

let tmp = '';
let homeDir = '';
let projectDir = '';
let guardStateDir = '';
let logPath = '';

beforeAll(async () => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'tool-policy-custom-')));
  homeDir = join(tmp, 'home');
  projectDir = join(tmp, 'project');
  const stateDir = join(tmp, 'state');
  for (const dir of [join(homeDir, '.omc'), join(projectDir, 'src'), stateDir]) {
    mkdirSync(dir, { recursive: true });
  }
  // The hook keeps its state under the state root it resolves for the project; the tests write the same place.
  const previous = process.env.OMC_STATE_DIR;
  process.env.OMC_STATE_DIR = stateDir;
  try {
    guardStateDir = join(await resolveOmcStateRoot(projectDir), 'state');
    logPath = join(guardStateDir, 'tool-policy-log.jsonl');
  } finally {
    if (previous === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previous;
  }
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(join(projectDir, '.omc'), { recursive: true, force: true });
  rmSync(join(homeDir, '.omc'), { recursive: true, force: true });
  mkdirSync(join(homeDir, '.omc'), { recursive: true });
  rmSync(logPath, { force: true });
});

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

function hookEnv() {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|DISABLE_OMC|CODEX)/i.test(key)),
  );
  return {
    ...base,
    HOME: homeDir,
    USERPROFILE: homeDir,
    CLAUDE_CONFIG_DIR: join(homeDir, '.claude'),
    OMC_STATE_DIR: join(tmp, 'state'),
    OMC_JEV_LOG_DIR: join(tmp, 'logs'),
    OMC_JEV_QUIET: '1',
    OMC_SESSION_GUARD: '1',
  };
}

function callTool(toolName, toolInput, cwd = projectDir) {
  const payload = {
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: toolInput,
    session_id: SESSION,
    tool_use_id: `t-${Math.random().toString(36).slice(2, 8)}`,
    cwd,
  };
  return spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify(payload),
    env: hookEnv(),
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

function outputOf(result) {
  expect(result.status, result.stderr).toBe(0);
  const text = result.stdout.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(text.split('\n').filter(Boolean).pop() ?? 'null');
  }
}

// 'allow' when the hook says nothing about the call, otherwise the decision it gives.
function decisionOf(result) {
  return outputOf(result)?.hookSpecificOutput?.permissionDecision ?? 'allow';
}

function reasonOf(result) {
  return outputOf(result)?.hookSpecificOutput?.permissionDecisionReason ?? '';
}

function writeCustom(name, source) {
  const dir = join(projectDir, '.omc', 'tool-policies');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, source);
  return path;
}

function writeUser(body) {
  writeFileSync(join(homeDir, '.omc', 'tool-policies.json'), JSON.stringify(body));
}

// A pack installed the way `omc tool-policy add` leaves it: manifest, policy files and SHA256SUMS.
function writePack(name, manifest, files) {
  const dir = join(homeDir, '.omc', 'tool-policy-packs', name);
  const all = { 'manifest.json': `${JSON.stringify(manifest, null, 2)}\n`, ...files };
  for (const [file, body] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), body);
  }
  writeFileSync(join(dir, 'SHA256SUMS'), Object.entries(all).map(([file, body]) => `${sha256(body)}  ${file}\n`).join(''));
  return dir;
}

function logRows() {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function directCall(command, env = {}) {
  return evaluateToolPolicies({
    toolName: 'Bash',
    toolInput: { command },
    cwd: projectDir,
    home: homeDir,
    stateDir: guardStateDir,
    env,
  });
}

describe('custom tool policies: a file runs only after trust', () => {
  it('skips an untrusted policy file and logs it as untrusted', () => {
    writeCustom('no-foo.mjs', FOO_POLICY);
    expect(decisionOf(callTool('Bash', { command: 'foo' }))).toBe('allow');
    expect(logRows()).toContainEqual(expect.objectContaining({ policy: 'no-foo.mjs', decision: 'untrusted', tool: 'Bash' }));
  });

  it('denies with the reason of a trusted policy file, and allows what the policy does not refuse', () => {
    const path = writeCustom('no-foo.mjs', FOO_POLICY);
    trustPolicyFile({ path, cwd: projectDir, home: homeDir });
    const denied = callTool('Bash', { command: 'foo' });
    expect(decisionOf(denied)).toBe('deny');
    expect(reasonOf(denied)).toContain('foo is refused');
    expect(decisionOf(callTool('Bash', { command: 'ls' }))).toBe('allow');
  });

  it('runs a trusted policy file of the project root for a call made in a subdirectory', () => {
    mkdirSync(join(projectDir, '.git'));
    try {
      trustPolicyFile({ path: writeCustom('no-foo.mjs', FOO_POLICY), cwd: projectDir, home: homeDir });
      expect(decisionOf(callTool('Bash', { command: 'foo' }, join(projectDir, 'src')))).toBe('deny');
    } finally {
      rmSync(join(projectDir, '.git'), { recursive: true, force: true });
    }
  });

  it('refuses to trust a policy file the hook does not read, and names the two directories it reads', () => {
    mkdirSync(join(projectDir, '.git'));
    const sub = join(projectDir, 'src');
    const stray = join(sub, '.omc', 'tool-policies', 'no-foo.mjs');
    try {
      mkdirSync(dirname(stray), { recursive: true });
      writeFileSync(stray, FOO_POLICY);
      expect(() => trustPolicyFile({ path: stray, cwd: sub, home: homeDir })).toThrow(join(projectDir, '.omc', 'tool-policies'));
      expect(() => trustPolicyFile({ path: stray, cwd: sub, home: homeDir })).toThrow(join(homeDir, '.omc', 'tool-policies'));
      const outside = join(tmp, 'outside', 'no-foo.mjs');
      mkdirSync(dirname(outside), { recursive: true });
      writeFileSync(outside, FOO_POLICY);
      expect(() => trustPolicyFile({ path: outside, cwd: sub, home: homeDir })).toThrow('is not read by the hook');
      expect(existsSync(join(homeDir, '.omc', 'tool-policy-trust.json'))).toBe(false);
      // The user directory is read from any working directory, so a file there is trusted from the subdirectory.
      const user = join(homeDir, '.omc', 'tool-policies', 'user-rule.mjs');
      mkdirSync(dirname(user), { recursive: true });
      writeFileSync(user, FOO_POLICY);
      expect(trustPolicyFile({ path: user, cwd: sub, home: homeDir }).sha256).toBe(sha256(FOO_POLICY));
    } finally {
      rmSync(join(sub, '.omc'), { recursive: true, force: true });
      rmSync(join(projectDir, '.git'), { recursive: true, force: true });
    }
  });

  it('loses trust when the file changes, until it is trusted again', () => {
    const path = writeCustom('no-foo.mjs', FOO_POLICY);
    trustPolicyFile({ path, cwd: projectDir, home: homeDir });
    writeFileSync(path, `${FOO_POLICY}// edited\n`);
    expect(decisionOf(callTool('Bash', { command: 'foo' }))).toBe('allow');
    expect(logRows()).toContainEqual(expect.objectContaining({ policy: 'no-foo.mjs', decision: 'untrusted' }));
  });

  it('records the real path and the SHA-256 of the file in the trust file', () => {
    const path = writeCustom('no-foo.mjs', FOO_POLICY);
    trustPolicyFile({ path, cwd: projectDir, home: homeDir });
    const trust = JSON.parse(readFileSync(join(homeDir, '.omc', 'tool-policy-trust.json'), 'utf8'));
    expect(trust[realpathSync(path)]).toBe(sha256(FOO_POLICY));
  });

  it('allows the call and logs an error row when the policy throws', async () => {
    const path = writeCustom('boom.mjs', THROW_POLICY);
    trustPolicyFile({ path, cwd: projectDir, home: homeDir });
    expect(await directCall('ls')).toBeNull();
    expect(logRows()).toContainEqual(expect.objectContaining({ policy: 'boom', decision: 'error' }));
  });

  it('trusts a file reached through a linked directory under its real path, and runs it', () => {
    const shared = join(tmp, 'shared-policies');
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, 'no-foo.mjs'), FOO_POLICY);
    mkdirSync(join(projectDir, '.omc'), { recursive: true });
    const link = join(projectDir, '.omc', 'tool-policies');
    symlinkSync(shared, link, process.platform === 'win32' ? 'junction' : 'dir');
    trustPolicyFile({ path: join(link, 'no-foo.mjs'), cwd: projectDir, home: homeDir });
    const trust = JSON.parse(readFileSync(join(homeDir, '.omc', 'tool-policy-trust.json'), 'utf8'));
    expect(trust[realpathSync(join(shared, 'no-foo.mjs'))]).toBe(sha256(FOO_POLICY));
    expect(trust[join(link, 'no-foo.mjs')]).toBeUndefined();
    expect(decisionOf(callTool('Bash', { command: 'foo' }))).toBe('deny');
  });

  it('does not run the code of an untrusted policy file, and runs the trusted one', () => {
    const untrustedMarker = join(tmp, 'untrusted-ran');
    const trustedMarker = join(tmp, 'trusted-ran');
    const withMarker = (marker) => `import { writeFileSync } from 'fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\n${FOO_POLICY}`;
    writeCustom('a-untrusted.mjs', withMarker(untrustedMarker));
    trustPolicyFile({ path: writeCustom('b-trusted.mjs', withMarker(trustedMarker)), cwd: projectDir, home: homeDir });
    expect(decisionOf(callTool('Bash', { command: 'foo' }))).toBe('deny');
    expect(existsSync(trustedMarker)).toBe(true);
    expect(existsSync(untrustedMarker)).toBe(false);
  });

  it('gives up on a policy that runs past OMC_TOOL_POLICY_TIMEOUT_MS and allows the call', async () => {
    const path = writeCustom('spin.mjs', SPIN_POLICY);
    trustPolicyFile({ path, cwd: projectDir, home: homeDir });
    const started = Date.now();
    expect(await directCall('ls', { OMC_TOOL_POLICY_TIMEOUT_MS: '500' })).toBeNull();
    expect(Date.now() - started).toBeLessThan(10000);
    expect(logRows()).toContainEqual(expect.objectContaining({ policy: 'spin.mjs', decision: 'timeout' }));
  });
});

describe('installed pack policy that is unavailable', () => {
  it('denies the declared tools under enforce when the policy file does not load', () => {
    writePack('demo', PACK_MANIFEST, { 'guard.mjs': GUARD_BROKEN });
    writeUser({ enabledPolicies: ['demo/guard'] });
    const bash = callTool('Bash', { command: 'ls' });
    expect(decisionOf(bash)).toBe('deny');
    expect(reasonOf(bash)).toContain('unavailable');
    expect(reasonOf(bash)).toContain('omc tool-policy list');
    expect(decisionOf(callTool('Read', { file_path: join(projectDir, 'a.txt') }))).toBe('allow');
  });

  it('logs would-deny and lets the call through in observe mode', () => {
    writePack('demo', PACK_MANIFEST, { 'guard.mjs': GUARD_BROKEN });
    writeUser({ enabledPolicies: ['demo/guard'], mode: 'observe' });
    expect(decisionOf(callTool('Bash', { command: 'ls' }))).toBe('allow');
    expect(logRows()).toContainEqual(expect.objectContaining({ policy: 'demo/guard', decision: 'would-deny' }));
  });

  it('is unavailable when the policy file no longer matches its SHA256SUMS', () => {
    const dir = writePack('demo', PACK_MANIFEST, { 'guard.mjs': GUARD_OK });
    writeFileSync(join(dir, 'guard.mjs'), `${GUARD_OK}// tampered\n`);
    writeUser({ enabledPolicies: ['demo/guard'] });
    expect(decisionOf(callTool('Bash', { command: 'ls' }))).toBe('deny');
  });

  it('is not enforced once it is removed from the switch', () => {
    writePack('demo', PACK_MANIFEST, { 'guard.mjs': GUARD_BROKEN });
    writeUser({ enabledPolicies: [] });
    expect(decisionOf(callTool('Bash', { command: 'ls' }))).toBe('allow');
  });

  it('allows the call, not deny, when the policy runs past the timeout', async () => {
    writePack('demo', PACK_MANIFEST, { 'guard.mjs': GUARD_SPIN });
    writeUser({ enabledPolicies: ['demo/guard'] });
    expect(await directCall('ls', { OMC_TOOL_POLICY_TIMEOUT_MS: '500' })).toBeNull();
    expect(logRows()).toContainEqual(expect.objectContaining({ policy: 'demo/guard', decision: 'timeout' }));
  });

  it('enforces the unavailable deny over an earlier catalog instruct hit on the same call', async () => {
    const dir = writePack('demo', PACK_MANIFEST, { 'guard.mjs': GUARD_OK });
    writeFileSync(join(dir, 'guard.mjs'), `${GUARD_OK}// tampered\n`);
    writeFileSync(join(projectDir, 'pnpm-lock.yaml'), '');
    writeUser({ enabledPolicies: ['warn-package-manager', 'demo/guard'] });
    try {
      expect(await directCall('npm install lodash')).toMatchObject({ decision: 'deny', policy: 'demo/guard' });
      expect(logRows()).toContainEqual(expect.objectContaining({ policy: 'warn-package-manager', decision: 'instruct' }));
      expect(logRows()).toContainEqual(expect.objectContaining({ policy: 'demo/guard', decision: 'deny' }));
    } finally {
      rmSync(join(projectDir, 'pnpm-lock.yaml'), { force: true });
    }
  });
});

describe('installed pack policy: a healthy policy, the manifest tools and a missing pack', () => {
  it('a healthy pack policy denies the call it refuses', () => {
    writePack('demo', PACK_MANIFEST, { 'guard.mjs': DENY_ANY });
    writeUser({ enabledPolicies: ['demo/guard'] });
    const bash = callTool('Bash', { command: 'ls' });
    expect(decisionOf(bash)).toBe('deny');
    expect(reasonOf(bash)).toContain('guard refuses');
  });

  it('a pack policy that throws allows the call and logs an error row, and does not deny', () => {
    writePack('demo', PACK_MANIFEST, { 'guard.mjs': THROW_GUARD });
    writeUser({ enabledPolicies: ['demo/guard'] });
    expect(decisionOf(callTool('Bash', { command: 'ls' }))).toBe('allow');
    expect(logRows()).toContainEqual(expect.objectContaining({ policy: 'demo/guard', decision: 'error' }));
  });

  it('does not start a pack policy for a tool its manifest does not list', () => {
    writePack('demo', PACK_MANIFEST, { 'guard.mjs': DENY_ANY });
    writeUser({ enabledPolicies: ['demo/guard'] });
    expect(decisionOf(callTool('Read', { file_path: join(projectDir, 'a.txt') }))).toBe('allow');
    expect(logRows()).toEqual([]);
  });

  it('logs a missing row, and denies nothing, when the enabled pack is not installed', async () => {
    writeUser({ enabledPolicies: ['demo/guard'] });
    expect(await directCall('ls')).toBeNull();
    expect(logRows()).toContainEqual(expect.objectContaining({ policy: 'demo/guard', decision: 'missing' }));
  });
});

describe('custom tool policies: stdout and an unreadable policy directory', () => {
  it('a policy that prints keeps its text out of stdout, and its deny still counts', async () => {
    const write = vi.spyOn(process.stdout, 'write');
    try {
      trustPolicyFile({ path: writeCustom('printer.mjs', PRINT_DENY), cwd: projectDir, home: homeDir });
      writeUser({ enabledPolicies: [] });
      expect(await directCall('ls')).toMatchObject({ decision: 'deny', policy: 'printer' });
      // The worker's output reaches the parent asynchronously, so give it a turn before reading the spy.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(write.mock.calls.map((call) => String(call[0])).join('')).not.toContain('printed-by-policy');
    } finally {
      write.mockRestore();
    }
  });

  it('the hook output keeps the decision of a policy that prints', () => {
    trustPolicyFile({ path: writeCustom('printer.mjs', PRINT_DENY), cwd: projectDir, home: homeDir });
    writeUser({ enabledPolicies: [] });
    const result = callTool('Bash', { command: 'ls' });
    expect(result.stdout).not.toContain('printed-by-policy');
    expect(decisionOf(result)).toBe('deny');
  });

  it('a file where the project policy directory should be does not switch off the other policies', async () => {
    mkdirSync(join(projectDir, '.omc'), { recursive: true });
    writeFileSync(join(projectDir, '.omc', 'tool-policies'), 'not a directory\n');
    writeUser({ enabledPolicies: ['block-sudo'] });
    expect(await directCall('sudo ls')).toMatchObject({ decision: 'deny', policy: 'block-sudo' });
    expect(logRows()).toContainEqual(expect.objectContaining({ policy: join(projectDir, '.omc', 'tool-policies'), decision: 'error' }));
  });
});

describe('custom tool policies: observe mode, dry run and the strongest hit', () => {
  it('observe mode logs a trusted custom deny as would-deny and lets the call through', async () => {
    trustPolicyFile({ path: writeCustom('no-foo.mjs', FOO_POLICY), cwd: projectDir, home: homeDir });
    writeUser({ enabledPolicies: [], mode: 'observe' });
    expect(await directCall('foo')).toBeNull();
    expect(logRows()).toContainEqual(expect.objectContaining({ policy: 'no-foo', decision: 'would-deny' }));
  });

  it('a dry run enforces in observe mode and writes no log row', async () => {
    trustPolicyFile({ path: writeCustom('no-foo.mjs', FOO_POLICY), cwd: projectDir, home: homeDir });
    writeUser({ enabledPolicies: [], mode: 'observe' });
    const verdict = await evaluateToolPolicies({
      toolName: 'Bash',
      toolInput: { command: 'foo' },
      cwd: projectDir,
      home: homeDir,
      stateDir: guardStateDir,
      env: {},
      dryRun: true,
    });
    expect(verdict).toMatchObject({ decision: 'deny', policy: 'no-foo' });
    expect(logRows()).toEqual([]);
  });

  it('an ask beats an instruct on the same call', async () => {
    trustPolicyFile({ path: writeCustom('a-instruct.mjs', decisionPolicy('instruct-rule', 'instruct')), cwd: projectDir, home: homeDir });
    trustPolicyFile({ path: writeCustom('b-ask.mjs', decisionPolicy('ask-rule', 'ask')), cwd: projectDir, home: homeDir });
    expect(await directCall('ls')).toMatchObject({ decision: 'ask', policy: 'ask-rule' });
  });

  it('a deny beats an ask on the same call', async () => {
    trustPolicyFile({ path: writeCustom('a-ask.mjs', decisionPolicy('ask-rule', 'ask')), cwd: projectDir, home: homeDir });
    trustPolicyFile({ path: writeCustom('b-deny.mjs', decisionPolicy('deny-rule', 'deny')), cwd: projectDir, home: homeDir });
    expect(await directCall('ls')).toMatchObject({ decision: 'deny', policy: 'deny-rule' });
  });

  it('equal strength keeps the earlier hit: the first file by name', async () => {
    trustPolicyFile({ path: writeCustom('a-first.mjs', decisionPolicy('first-rule', 'instruct')), cwd: projectDir, home: homeDir });
    trustPolicyFile({ path: writeCustom('b-second.mjs', decisionPolicy('second-rule', 'instruct')), cwd: projectDir, home: homeDir });
    expect(await directCall('ls')).toMatchObject({ decision: 'instruct', policy: 'first-rule' });
  });
});
