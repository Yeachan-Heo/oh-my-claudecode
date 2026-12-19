import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { execFileSync, spawn, spawnSync } from 'child_process';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { stateClearTool, stateWriteTool } from '../tools/state-tools.js';
// @ts-expect-error Local hook library is a JS module loaded directly by the tests.
import { checkApprovedSpec, SPEC_CHANGED_REASON } from '../../scripts/lib/spec-approval.mjs';
// @ts-expect-error Local hook helper is a JS module loaded directly by the tests.
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('../../scripts/pre-tool-enforcer.mjs', import.meta.url));
const SESSION_ID = 'spec-approval-session';
const SPEC_TEXT = '# Deep Interview Spec: demo\n\n## Goal\nAdd a flag.\n';

let tmp = '';
let homeDir = '';
let projectDir = '';
let stateDir = '';
let omcRoot = '';
let specPath = '';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function writeSessionState(fileName: string, state: Record<string, unknown>): void {
  const sessionDir = join(omcRoot, 'state', 'sessions', SESSION_ID);
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, fileName), JSON.stringify(state));
}

function writeDeepInterviewState(fields: Record<string, unknown>): void {
  writeSessionState('deep-interview-state.json', { active: false, ...fields });
}

// The approval has its own state file (spec-approval-state.json), written by the Crystallize step.
function writeApprovalState(fields: Record<string, unknown>): void {
  writeSessionState('spec-approval-state.json', fields);
}

function approve(): void {
  writeApprovalState({ approved_spec_path: specPath, approved_spec_sha256: sha256(SPEC_TEXT) });
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'spec-approval-'));
  homeDir = join(tmp, 'home');
  projectDir = join(tmp, 'project');
  stateDir = join(tmp, 'state');
  specPath = join(projectDir, '.omc', 'specs', 'deep-interview-demo.md');
  mkdirSync(join(homeDir, '.claude'), { recursive: true });
  mkdirSync(join(projectDir, '.omc', 'specs'), { recursive: true });
  writeFileSync(specPath, SPEC_TEXT);
  // The hook and the library both resolve the state root with the same resolver.
  process.env.OMC_STATE_DIR = stateDir;
  omcRoot = await resolveOmcStateRoot(projectDir);
  delete process.env.OMC_STATE_DIR;
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('checkApprovedSpec (spec approval gate)', () => {
  beforeEach(() => {
    rmSync(join(omcRoot, 'state', 'sessions', SESSION_ID), { recursive: true, force: true });
  });

  it('allows an execution skill when the approved spec hash still matches the file on disk', () => {
    approve();
    expect(checkApprovedSpec(omcRoot, SESSION_ID, 'ralph')).toEqual({ allowed: true });
  });

  it('denies an execution skill with the approval reason when the spec changed after approval', () => {
    approve();
    writeFileSync(specPath, `${SPEC_TEXT}## Added later\n`);
    try {
      expect(checkApprovedSpec(omcRoot, SESSION_ID, 'autopilot')).toEqual({ allowed: false, reason: SPEC_CHANGED_REASON });
    } finally {
      writeFileSync(specPath, SPEC_TEXT);
    }
  });

  it('denies when the approved spec file is missing', () => {
    writeApprovalState({ approved_spec_path: join(projectDir, '.omc', 'specs', 'missing.md'), approved_spec_sha256: sha256(SPEC_TEXT) });
    const verdict = checkApprovedSpec(omcRoot, SESSION_ID, 'team');
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toMatch(/approved spec file is missing/);
  });

  it('denies a relative approved path, because the hook cannot tell which directory it names', () => {
    writeApprovalState({ approved_spec_path: '.omc/specs/deep-interview-demo.md', approved_spec_sha256: sha256(SPEC_TEXT) });
    expect(checkApprovedSpec(omcRoot, SESSION_ID, 'ultragoal').allowed).toBe(false);
  });

  it('allows when the deep-interview state has no approval fields', () => {
    writeDeepInterviewState({ threshold_source: 'default' });
    writeFileSync(specPath, `${SPEC_TEXT}changed\n`);
    try {
      expect(checkApprovedSpec(omcRoot, SESSION_ID, 'ralph')).toEqual({ allowed: true });
    } finally {
      writeFileSync(specPath, SPEC_TEXT);
    }
  });

  it('allows when there is no deep-interview state at all', () => {
    expect(checkApprovedSpec(omcRoot, 'no-such-session', 'ralph')).toEqual({ allowed: true });
  });

  it('allows a skill that is not an execution skill, even when the spec changed', () => {
    approve();
    writeFileSync(specPath, `${SPEC_TEXT}changed\n`);
    try {
      expect(checkApprovedSpec(omcRoot, SESSION_ID, 'deep-interview')).toEqual({ allowed: true });
    } finally {
      writeFileSync(specPath, SPEC_TEXT);
    }
  });

  it('matches the skill name with the plugin prefix', () => {
    approve();
    writeFileSync(specPath, `${SPEC_TEXT}changed\n`);
    try {
      expect(checkApprovedSpec(omcRoot, SESSION_ID, 'oh-my-claudecode:ralph').allowed).toBe(false);
    } finally {
      writeFileSync(specPath, SPEC_TEXT);
    }
  });
});

describe('state_write spec-approval computes the hash itself', () => {
  const HASH_SESSION = 'spec-approval-hash-session';

  // A repository of its own with one spec file; state_write reads the file from the working directory it is given.
  async function withRepo(run: (repo: string, repoSpec: string, stateRoot: string) => Promise<void>): Promise<void> {
    const repo = mkdtempSync(join(tmpdir(), 'spec-approval-hash-'));
    const savedStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateDir;
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(repo);
    try {
      spawnSync('git', ['init'], { cwd: repo, stdio: 'pipe' });
      mkdirSync(join(repo, '.omc', 'specs'), { recursive: true });
      const repoSpec = join(repo, '.omc', 'specs', 'deep-interview-hash.md');
      writeFileSync(repoSpec, SPEC_TEXT);
      await run(repo, repoSpec, await resolveOmcStateRoot(repo));
    } finally {
      cwd.mockRestore();
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
      rmSync(repo, { recursive: true, force: true });
    }
  }

  it('a hash the caller passes is replaced by the hash of the file, so the approval holds', async () => {
    await withRepo(async (repo, repoSpec, stateRoot) => {
      const result = await stateWriteTool.handler({
        mode: 'spec-approval',
        session_id: HASH_SESSION,
        workingDirectory: repo,
        state: { approved_spec_path: repoSpec, approved_spec_sha256: '0'.repeat(64) },
      });
      expect(result.isError).not.toBe(true);
      expect(checkApprovedSpec(stateRoot, HASH_SESSION, 'ralph')).toEqual({ allowed: true });
    });
  });

  it('a relative path is refused and no approval is written', async () => {
    await withRepo(async (repo, _repoSpec, stateRoot) => {
      const result = await stateWriteTool.handler({
        mode: 'spec-approval',
        session_id: HASH_SESSION,
        workingDirectory: repo,
        state: { approved_spec_path: '.omc/specs/deep-interview-hash.md' },
      });
      expect(result.isError).toBe(true);
      expect(existsSync(join(stateRoot, 'state', 'sessions', HASH_SESSION, 'spec-approval-state.json'))).toBe(false);
    });
  });

  it('a path that is not a readable file is refused at approval time', async () => {
    await withRepo(async (repo) => {
      const result = await stateWriteTool.handler({
        mode: 'spec-approval',
        session_id: HASH_SESSION,
        workingDirectory: repo,
        state: { approved_spec_path: join(repo, '.omc', 'specs', 'missing.md') },
      });
      expect(result.isError).toBe(true);
    });
  });

  it('refuses a directory, a file outside .omc/specs and a spec over 1 MB, and writes no approval', async () => {
    await withRepo(async (repo, _repoSpec, stateRoot) => {
      const outside = join(repo, 'outside.md');
      writeFileSync(outside, SPEC_TEXT);
      const big = join(repo, '.omc', 'specs', 'big.md');
      writeFileSync(big, Buffer.alloc(1024 * 1024 + 1, 'a'));
      for (const approvedSpecPath of [join(repo, '.omc', 'specs'), outside, big]) {
        const result = await stateWriteTool.handler({
          mode: 'spec-approval',
          session_id: HASH_SESSION,
          workingDirectory: repo,
          state: { approved_spec_path: approvedSpecPath },
        });
        expect(result.isError, approvedSpecPath).toBe(true);
      }
      expect(existsSync(join(stateRoot, 'state', 'sessions', HASH_SESSION, 'spec-approval-state.json'))).toBe(false);
    });
  });

  it.skipIf(process.platform === 'win32')('refuses a FIFO without reading it, so a writer that never closes cannot block the server', async () => {
    await withRepo(async (repo, _repoSpec, stateRoot) => {
      const fifo = join(repo, '.omc', 'specs', 'pipe.md');
      execFileSync('mkfifo', [fifo]);
      // A writer in another process. A read of the FIFO returns once it writes and closes; a refusal never opens the FIFO,
      // so the writer stays blocked and is killed below.
      const writer = spawn(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(fifo)}, 'x')`], { stdio: 'ignore' });
      try {
        const result = await stateWriteTool.handler({
          mode: 'spec-approval',
          session_id: HASH_SESSION,
          workingDirectory: repo,
          state: { approved_spec_path: fifo },
        });
        expect(result.isError).toBe(true);
        expect(existsSync(join(stateRoot, 'state', 'sessions', HASH_SESSION, 'spec-approval-state.json'))).toBe(false);
      } finally {
        writer.kill();
      }
    });
  });

  it('state_clear of spec-approval writes no cancel signal, so no running mode is held back for 30 seconds', async () => {
    await withRepo(async (repo, repoSpec, stateRoot) => {
      const approval = await stateWriteTool.handler({
        mode: 'spec-approval',
        session_id: HASH_SESSION,
        workingDirectory: repo,
        state: { approved_spec_path: repoSpec },
      });
      expect(approval.isError).not.toBe(true);
      const cleared = await stateClearTool.handler({ mode: 'spec-approval', session_id: HASH_SESSION, workingDirectory: repo });
      expect(cleared.isError).not.toBe(true);
      expect(existsSync(join(stateRoot, 'state', 'sessions', HASH_SESSION, 'cancel-signal-state.json'))).toBe(false);
    });
  });

  it('the denial names the recovery step, state_clear with mode spec-approval', () => {
    approve();
    writeFileSync(specPath, `${SPEC_TEXT}## Changed\n`);
    try {
      const verdict = checkApprovedSpec(omcRoot, SESSION_ID, 'ralph');
      expect(verdict).toEqual({ allowed: false, reason: SPEC_CHANGED_REASON });
      expect(verdict.reason).toContain('state_clear(mode="spec-approval")');
    } finally {
      writeFileSync(specPath, SPEC_TEXT);
    }
  });
});

describe('PreToolUse Skill branch wiring (pre-tool-enforcer.mjs)', () => {
  function runSkill(skill: string): { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } } {
    const env: NodeJS.ProcessEnv = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|DISABLE_OMC|CODEX)/i.test(key))),
      HOME: homeDir,
      USERPROFILE: homeDir,
      CLAUDE_CONFIG_DIR: join(homeDir, '.claude'),
      OMC_STATE_DIR: stateDir,
      OMC_JEV_LOG_DIR: join(tmp, 'logs'),
      OMC_JEV_QUIET: '1',
    };
    const result = spawnSync(process.execPath, [SCRIPT_PATH], {
      cwd: projectDir,
      env,
      encoding: 'utf8',
      input: JSON.stringify({
        hook_event_name: 'PreToolUse',
        tool_name: 'Skill',
        tool_input: { skill },
        session_id: SESSION_ID,
        cwd: projectDir,
      }),
    });
    return JSON.parse(String(result.stdout || '{}') || '{}');
  }

  it('denies an execution skill with the approval reason when the approved spec changed', () => {
    approve();
    writeFileSync(specPath, `${SPEC_TEXT}changed\n`);
    try {
      const output = runSkill('ralph');
      expect(output.hookSpecificOutput?.permissionDecision).toBe('deny');
      expect(output.hookSpecificOutput?.permissionDecisionReason).toContain(SPEC_CHANGED_REASON);
    } finally {
      writeFileSync(specPath, SPEC_TEXT);
    }
  });

  it('does not deny an execution skill while the approved spec matches', () => {
    approve();
    expect(runSkill('ralph').hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });
});

describe('approval survives the deep-interview release (real state_write handler)', () => {
  it('still denies an execution skill after the spec is edited, once the Phase 5 release write has run', async () => {
    // A repository of its own: state_write accepts only working directories of the current repository.
    const repo = mkdtempSync(join(tmpdir(), 'spec-approval-release-'));
    const savedStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateDir;
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(repo);
    try {
      spawnSync('git', ['init'], { cwd: repo, stdio: 'pipe' });
      mkdirSync(join(repo, '.omc', 'specs'), { recursive: true });
      const repoSpec = join(repo, '.omc', 'specs', 'deep-interview-release.md');
      writeFileSync(repoSpec, SPEC_TEXT);
      const repoStateRoot = await resolveOmcStateRoot(repo);

      // The Crystallize step records the approval through its own state mode, as the skill instructs.
      const approval = await stateWriteTool.handler({
        mode: 'spec-approval',
        session_id: SESSION_ID,
        workingDirectory: repo,
        state: { approved_spec_path: repoSpec, approved_spec_sha256: sha256(SPEC_TEXT) },
      });
      expect(approval.isError).not.toBe(true);

      // Phase 5 releases the interview state on explicit execution selection.
      const release = await stateWriteTool.handler({
        mode: 'deep-interview',
        active: false,
        current_phase: 'pending_approval',
        session_id: SESSION_ID,
        workingDirectory: repo,
      });
      expect(release.isError).not.toBe(true);

      writeFileSync(repoSpec, `${SPEC_TEXT}## Edited after approval\n`);
      expect(checkApprovedSpec(repoStateRoot, SESSION_ID, 'autopilot')).toEqual({ allowed: false, reason: SPEC_CHANGED_REASON });
    } finally {
      cwd.mockRestore();
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
