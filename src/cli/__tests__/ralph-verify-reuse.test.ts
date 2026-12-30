import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { ralphCloseout, ralphVerify as ralphVerifyBase } from '../commands/ralph.js';

// These tests predate PRD feedback-command approval; they drive verify directly,
// so auto-approve the fixture PRD. The approval contract has its own test file.
const ralphVerify = (options: Parameters<typeof ralphVerifyBase>[0], directory?: string, now?: Date) => ralphVerifyBase({ approve: true, ...options }, directory, now);
import { getStoryGoverningCriteriaRevision } from '../../hooks/ralph/prd.js';

const tempRoots: string[] = [];
const SESSION = 'session-verify-reuse';
const NOW = new Date('2026-12-16T12:00:00Z');

function git(cwd: string, args: string[]): void {
  execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd, stdio: 'pipe' });
}

interface Workspace {
  directory: string;
  counter: string;
  cachePath: string;
}

/** A repository with one commit, and a counter file in its own temp directory outside the repository. */
function workspace(): Workspace {
  const directory = mkdtempSync(join(tmpdir(), 'omc-ralph-verify-reuse-'));
  tempRoots.push(directory);
  git(directory, ['init', '--quiet']);
  writeFileSync(join(directory, 'tracked.txt'), 'v1\n');
  git(directory, ['add', 'tracked.txt']);
  git(directory, ['commit', '--quiet', '-m', 'init']);
  const counterDir = mkdtempSync(join(tmpdir(), 'omc-ralph-verify-counter-'));
  tempRoots.push(counterDir);
  return {
    directory,
    counter: join(counterDir, 'runs.txt'),
    cachePath: join(directory, '.omc', 'state', 'sessions', SESSION, 'ralph-verify-cache.json'),
  };
}

/** A feedback command that appends one line to the counter file each time it runs. */
function countingCommand(counter: string): string {
  return `node -e "require('fs').appendFileSync('${counter}', 'run\\n')"`;
}

function runCount(counter: string): number {
  return existsSync(counter) ? readFileSync(counter, 'utf8').split('\n').filter(Boolean).length : 0;
}

function writePrd(directory: string, command: string, complete: boolean): void {
  const acceptanceCriteria = ['the change is verified'];
  const revision = getStoryGoverningCriteriaRevision({ acceptanceCriteria, criterionAmendments: undefined });
  const prdDir = join(directory, '.omc', 'state', 'sessions', SESSION);
  mkdirSync(prdDir, { recursive: true });
  writeFileSync(join(prdDir, 'prd.json'), JSON.stringify({
    project: 'verify-reuse',
    branchName: 'main',
    description: 'verify reuse fixture',
    feedbackCommands: [command],
    userStories: [{
      id: 'US-1',
      title: 'Story 1',
      description: 'test story',
      acceptanceCriteria,
      priority: 1,
      passes: complete,
      ...(complete ? { completionCriteriaRevision: revision, architectVerified: true, architectVerificationCriteriaRevision: revision } : {}),
    }],
  }, null, 2));
}

function capture<T>(fn: () => T): { code: T; output: string } {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const code = fn();
    return { code, output: [...log.mock.calls, ...error.mock.calls].map((args) => args.join(' ')).join('\n') };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  delete process.env.OMC_RALPH_VERIFY_REUSE;
  delete process.env.OMC_SESSION_ID;
});

describe('omc ralph verify result reuse', () => {
  it('reuses the remembered result when the HEAD and tree are unchanged', () => {
    process.env.OMC_RALPH_VERIFY_REUSE = '1';
    const { directory, counter, cachePath } = workspace();
    writePrd(directory, countingCommand(counter), false);

    const first = capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    const second = capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    expect(runCount(counter)).toBe(1);
    expect(first.output).not.toContain('reused');
    expect(second.output).toContain('reused');
    expect(second.output).toContain(cachePath);
    expect(existsSync(cachePath)).toBe(true);
  });

  it('runs the command again after a tracked file changes', () => {
    process.env.OMC_RALPH_VERIFY_REUSE = '1';
    const { directory, counter } = workspace();
    writePrd(directory, countingCommand(counter), false);
    capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    expect(runCount(counter)).toBe(1);

    writeFileSync(join(directory, 'tracked.txt'), 'v2\n');
    const third = capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    expect(runCount(counter)).toBe(2);
    expect(third.output).not.toContain('reused');
  });

  it('runs the command every time with --fresh', () => {
    process.env.OMC_RALPH_VERIFY_REUSE = '1';
    const { directory, counter } = workspace();
    writePrd(directory, countingCommand(counter), false);
    capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    const fresh = capture(() => ralphVerify({ session: SESSION, fresh: true }, directory, NOW));

    expect(runCount(counter)).toBe(2);
    expect(fresh.output).not.toContain('reused');
  });

  it('runs the command every time while the PRD is complete', () => {
    process.env.OMC_RALPH_VERIFY_REUSE = '1';
    const { directory, counter } = workspace();
    writePrd(directory, countingCommand(counter), true);
    capture(() => ralphCloseout({ session: SESSION, deslop: 'completed' }, directory, NOW));

    const first = capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    const second = capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    expect(runCount(counter)).toBe(2);
    expect(second.output).not.toContain('reused');
  });

  it('runs the command every time when the switch is off', () => {
    const { directory, counter, cachePath } = workspace();
    writePrd(directory, countingCommand(counter), false);

    capture(() => ralphVerify({ session: SESSION }, directory, NOW));
    const second = capture(() => ralphVerify({ session: SESSION }, directory, NOW));

    expect(runCount(counter)).toBe(2);
    expect(second.output).not.toContain('reused');
    expect(existsSync(cachePath)).toBe(false);
  });
});

describe('verify skill and verifier text', () => {
  const repoRoot = join(import.meta.dirname, '../../..');

  it('adds a Commit column to the evidence matrix', () => {
    const skill = readFileSync(join(repoRoot, 'skills', 'verify', 'SKILL.md'), 'utf8');
    const header = skill.split('\n').find((line) => line.startsWith('| Scenario |'));
    expect(header).toBeDefined();
    expect(header).toContain('| Commit |');
  });

  it('states the reuse rules in the Rules section', () => {
    const skill = readFileSync(join(repoRoot, 'skills', 'verify', 'SKILL.md'), 'utf8');
    const rules = skill.slice(skill.indexOf('## Rules'), skill.indexOf('## Evidence matrix'));
    expect(rules).toContain('importers');
    expect(rules).toContain('full run');
    expect(rules).toContain('without a commit');
  });

  it('defines fresh evidence by the HEAD and the tree digest', () => {
    const verifier = readFileSync(join(repoRoot, 'agents', 'verifier.md'), 'utf8');
    expect(verifier).toContain('HEAD');
    expect(verifier).toContain('tree digest');
    expect(verifier).toContain('reused');
  });
});
