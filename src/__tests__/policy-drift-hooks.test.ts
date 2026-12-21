/**
 * The policy drift notice through the two hook scripts: SessionStart (scripts/session-start.mjs) and ConfigChange
 * (scripts/policy-config-change.mjs). The notice is a systemMessage for the user, never model context. Needs dist/:
 * the scripts import the built policy module. Every test runs in its own temporary home and repository.
 */

import { execFileSync, spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { policyAcceptCommand } from '../cli/commands/policy.js';

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const SESSION_START = join(REPO_ROOT, 'scripts', 'session-start.mjs');
const CONFIG_CHANGE = join(REPO_ROOT, 'scripts', 'policy-config-change.mjs');
const CHECK_ID = 'policy/attestation-hash-mismatch';

let root = '';
let home = '';
let repo = '';
let savedHome: string | undefined;
let savedConfigDir: string | undefined;

// Without a build the two describe blocks below are skipped (not failed), so a plain test run without dist/ stays
// green. The job that builds dist (`npx tsc -p tsconfig.build.json`) runs them.
const HAS_DIST = existsSync(join(REPO_ROOT, 'dist', 'policy'));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'policy-drift-hooks-'));
  home = join(root, 'home');
  repo = join(root, 'repo');
  mkdirSync(home, { recursive: true });
  mkdirSync(repo);
  // Session start reports the policy only inside a workspace, which it finds through the repository marker.
  execFileSync('git', ['init', '-q'], { cwd: repo });
  // The accepted state is written with the same default locations the hook scripts read.
  savedHome = process.env.HOME;
  savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.HOME = home;
  delete process.env.CLAUDE_CONFIG_DIR;
  writeRepoFile('.omc/policy.jsonc', { permissions: { allowModes: ['default', 'acceptEdits'] } });
  writeRepoFile('.claude/settings.local.json', { permissions: { defaultMode: 'acceptEdits' } });
  expect(policyAcceptCommand({ cwd: repo })).toBe(0);
  // A fresh update-check cache keeps session start from asking the registry.
  mkdirSync(join(home, '.claude', '.omc'), { recursive: true });
  writeFileSync(join(home, '.claude', '.omc', 'update-check.json'), JSON.stringify({
    timestamp: Date.now(), latestVersion: '0.0.0', updateAvailable: false, source: 'npm',
    claudeCodeLatestVersion: '0.0.0', claudeCodeCheckedAt: Date.now(),
  }));
  writeRepoFile('.claude/settings.local.json', { permissions: { defaultMode: 'bypassPermissions' } });
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  rmSync(root, { recursive: true, force: true });
});

function writeRepoFile(relPath: string, content: unknown): void {
  const file = join(repo, relPath);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(content));
}

function hookEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '',
    HOME: home,
    LANG: 'C.UTF-8',
    CLAUDE_PLUGIN_ROOT: REPO_ROOT,
    OMC_HOOK_BACKGROUND_CHILD: '1',
    OMC_NOTIFY: '0',
    ...extra,
  };
}

// The last JSON object a hook printed.
function hookOutput(stdout: string): Record<string, unknown> {
  const line = stdout.trim().split('\n').filter((entry) => entry.startsWith('{')).pop() ?? '{}';
  return JSON.parse(line) as Record<string, unknown>;
}

function runSessionStart(env: Record<string, string>): Record<string, unknown> {
  const result = spawnSync(process.execPath, [SESSION_START], {
    cwd: repo,
    env: hookEnv(env),
    input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'policy-drift', cwd: repo, source: 'startup' }),
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(result.status, result.stderr).toBe(0);
  return hookOutput(result.stdout);
}

function runConfigChange(env: Record<string, string>, source: string): Record<string, unknown> {
  const result = spawnSync(process.execPath, [CONFIG_CHANGE], {
    cwd: repo,
    env: hookEnv(env),
    input: JSON.stringify({ hook_event_name: 'ConfigChange', session_id: 'policy-drift', cwd: repo, source }),
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(result.status, result.stderr).toBe(0);
  return hookOutput(result.stdout);
}

describe.skipIf(!HAS_DIST)('policy drift at session start', () => {
  it('puts the mismatch in systemMessage and keeps it out of the model context', () => {
    const output = runSessionStart({ OMC_POLICY_SESSION_CHECK: '1' });
    expect(String(output.systemMessage)).toContain(CHECK_ID);
    expect(String((output.hookSpecificOutput as { additionalContext?: string } | undefined)?.additionalContext ?? '')).not.toContain(CHECK_ID);
  });

  it('prints no mismatch while the switch is off', () => {
    const output = runSessionStart({});
    expect(JSON.stringify(output)).not.toContain(CHECK_ID);
  });
});

describe.skipIf(!HAS_DIST)('policy drift on a configuration change', () => {
  it('reports the mismatch in systemMessage for a change of local settings, with the switch on', () => {
    const output = runConfigChange({ OMC_POLICY_SESSION_CHECK: '1' }, 'local_settings');
    expect(output.systemMessage).toContain(CHECK_ID);
    expect(output.continue).toBe(true);
  });

  it('prints nothing for a source the check does not watch', () => {
    const output = runConfigChange({ OMC_POLICY_SESSION_CHECK: '1' }, 'skills');
    expect(output).toEqual({ continue: true, suppressOutput: true });
  });

  it('prints nothing while the switch is off', () => {
    const output = runConfigChange({}, 'local_settings');
    expect(output).toEqual({ continue: true, suppressOutput: true });
  });
});
