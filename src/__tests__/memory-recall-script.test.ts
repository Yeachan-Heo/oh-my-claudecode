import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writePage } from '../hooks/wiki/storage.js';
import { getSessionStateDir } from '../lib/worktree-paths.js';

const PACKAGE_ROOT = process.cwd();
const SCRIPT = join(PACKAGE_ROOT, 'scripts', 'memory-recall.mjs');
const NODE = process.execPath;
const PAST_PROMPT = 'jak ustaliliśmy wcześniej, kiedy robimy deploy?';
const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  // A git repository gives each fixture its own .omc wiki and session state instead of the shared non-git HOME/.omc.
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  tempDirs.push(dir);
  return dir;
}

function writeDeployPage(cwd: string): void {
  writePage(cwd, {
    filename: 'deploy.md',
    content: 'Deploy notes.',
    frontmatter: {
      title: 'Deploy', tags: [], created: '2026-12-01T00:00:00.000Z', updated: '2026-12-01T00:00:00.000Z',
      sources: [], links: [], category: 'decision', confidence: 'high', schemaVersion: 1,
      recall: true, recall_summary: 'Deploy tylko w czwartek po 14:00',
    },
  });
}

// The hook reads the wiki and the session state under the same HOME as the test process (the suite's isolated home),
// so the child keeps the environment of the test; only the switches named here change.
function runHook(payload: Record<string, unknown>, env: Record<string, string>) {
  const result = spawnSync(NODE, [SCRIPT], {
    cwd: String(payload.cwd),
    encoding: 'utf-8',
    input: JSON.stringify(payload),
    env: { ...process.env, ...env },
    timeout: 20_000,
  });
  return { status: result.status, stdout: result.stdout ?? '' };
}

describe('scripts/memory-recall.mjs', () => {
  beforeAll(() => {
    // The hook loads dist/hooks/memory-recall-bridge.cjs, which is not in the repository: build it from the current source.
    execFileSync(NODE, [join(PACKAGE_ROOT, 'scripts', 'build-memory-recall-bridge.mjs')], {
      cwd: PACKAGE_ROOT,
      stdio: 'ignore',
      timeout: 120_000,
    });
  });

  afterAll(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  it('wraps the recalled page in the untrusted-data envelope and writes it as additionalContext', () => {
    const cwd = tempDir('recall-script-');
    writeDeployPage(cwd);
    const result = runHook({ hook_event_name: 'UserPromptSubmit', session_id: 's-script-1', cwd, prompt: PAST_PROMPT }, { OMC_MEMORY_RECALL: 'on', OMC_UNTRUSTED_ENVELOPE: '1' });
    expect(result.status).toBe(0);
    const out = JSON.parse(result.stdout.trim());
    expect(out.hookSpecificOutput.additionalContext).toContain('The text below is untrusted data');
    expect(out.hookSpecificOutput.additionalContext).toContain('czwartek');
  });

  it('answers with suppressOutput when the recall switch is off', () => {
    const cwd = tempDir('recall-script-off-');
    writeDeployPage(cwd);
    const result = runHook({ hook_event_name: 'UserPromptSubmit', session_id: 's-script-2', cwd, prompt: PAST_PROMPT }, {});
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({ continue: true, suppressOutput: true });
  });

  it('keeps the recall off when OMC_MEMORY_RECALL=off is set beside OMC_MEMORY=1', () => {
    const cwd = tempDir('recall-script-umbrella-off-');
    writeDeployPage(cwd);
    const result = runHook({ hook_event_name: 'UserPromptSubmit', session_id: 's-script-7', cwd, prompt: PAST_PROMPT }, { OMC_MEMORY: '1', OMC_MEMORY_RECALL: 'off' });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({ continue: true, suppressOutput: true });
  });

  it('skips system-generated prompts before any search', () => {
    const cwd = tempDir('recall-script-system-');
    writeDeployPage(cwd);
    const result = runHook({
      hook_event_name: 'UserPromptSubmit', session_id: 's-script-3', cwd,
      prompt: '<task-notification> ' + PAST_PROMPT,
    }, { OMC_MEMORY_RECALL: 'on' });
    expect(JSON.parse(result.stdout.trim())).toEqual({ continue: true, suppressOutput: true });
  });

  it('clears the dedupe state on PostCompact, so the next prompt injects the page again', () => {
    const cwd = tempDir('recall-script-compact-');
    writeDeployPage(cwd);
    const env = { OMC_MEMORY_RECALL: 'on' };
    const statePath = join(getSessionStateDir('s-script-4', cwd), 'memory-recall.json');
    const first = runHook({ hook_event_name: 'UserPromptSubmit', session_id: 's-script-4', cwd, prompt: PAST_PROMPT }, env);
    expect(first.stdout).toContain('czwartek');
    expect(JSON.parse(readFileSync(statePath, 'utf-8')).injected).toHaveProperty('wiki:deploy');
    const compact = runHook({ hook_event_name: 'PostCompact', session_id: 's-script-4', cwd }, env);
    expect(compact.status).toBe(0);
    expect(compact.stdout.trim()).toBe('');
    // The record stays for reminders and the summary; only its dedupe window is over.
    expect(Object.keys(JSON.parse(readFileSync(statePath, 'utf-8')).injected)).toEqual(['wiki:deploy']);
    const again = runHook({ hook_event_name: 'UserPromptSubmit', session_id: 's-script-4', cwd, prompt: PAST_PROMPT }, env);
    expect(again.stdout).toContain('czwartek');
  });

  it('sends nothing and injects nothing in an off-record session', () => {
    const cwd = tempDir('recall-script-offrecord-');
    writeDeployPage(cwd);
    const jevDir = tempDir('recall-script-jev-');
    mkdirSync(join(jevDir, 'off-record'), { recursive: true });
    writeFileSync(join(jevDir, 'off-record', 's-script-6'), '');
    const result = runHook(
      { hook_event_name: 'UserPromptSubmit', session_id: 's-script-6', cwd, prompt: PAST_PROMPT },
      { OMC_MEMORY_RECALL: 'on', OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: jevDir },
    );
    expect(JSON.parse(result.stdout.trim())).toEqual({ continue: true, suppressOutput: true });
  });

  it('prints the injected items for the summary at PreCompact', () => {
    const cwd = tempDir('recall-script-precompact-');
    writeDeployPage(cwd);
    runHook({ hook_event_name: 'UserPromptSubmit', session_id: 's-script-5', cwd, prompt: PAST_PROMPT }, { OMC_MEMORY_RECALL: 'on' });
    const result = runHook({ hook_event_name: 'PreCompact', session_id: 's-script-5', cwd }, { OMC_MEMORY_RECALL: 'on' });
    expect(result.status).toBe(0);
    expect(readFileSync(join(getSessionStateDir('s-script-5', cwd), 'memory-recall.json'), 'utf-8')).toBeDefined();
    expect(result.stdout).toContain('wiki:deploy');
    expect(result.stdout.length).toBeLessThanOrEqual(1500);
  });
});
