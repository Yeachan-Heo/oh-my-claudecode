import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { consumeUserRequest, userRequestStorePath } from '../features/memory/confirmation.js';
import { SAVE_REMINDER } from '../hooks/memory-recall/save-reminder.js';
import { resolveSessionMemoryRoot } from '../hooks/project-memory/root.js';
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

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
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

  describe('remember requests and the save reminder', () => {
    const KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_JEV_LOG_DIR', 'OMC_MEMORY', 'OMC_MEMORY_RECALL', 'OMC_OFF_RECORD'] as const;
    const saved: Partial<Record<(typeof KEYS)[number], string | undefined>> = {};
    let base = '';
    let home = '';
    let repoCount = 0;

    beforeEach(() => {
      for (const key of KEYS) {
        saved[key] = process.env[key];
        delete process.env[key];
      }
      base = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-remember-')));
      home = join(base, 'home');
      mkdirSync(home, { recursive: true });
      process.env.HOME = home;
      process.env.USERPROFILE = home;
      process.env.OMC_HOME = join(base, 'omc');
    });

    afterEach(() => {
      for (const key of KEYS) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      rmSync(base, { recursive: true, force: true });
    });

    // A git repository under the test base: its own memory location and its own mark.
    function repo(): string {
      repoCount += 1;
      const dir = join(base, `repo-${repoCount}`);
      mkdirSync(dir, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
      return realpathSync.native(dir);
    }

    function rootOf(cwd: string): string {
      const session = resolveSessionMemoryRoot(cwd);
      if (!session.ok) throw new Error(session.reason);
      return session.root;
    }

    it.each([
      ['a Polish request', 'zapamiętaj, że wdrażamy w czwartek'],
      ['an English request', 'remember that we deploy on Thursday'],
      ['the marker line', 'omc: remember the deploy day'],
    ])('leaves the remember mark for %s', (_label, prompt) => {
      process.env.OMC_MEMORY = '1';
      const cwd = repo();
      const sessionId = `s-remember-${repoCount}`;
      const result = runHook({ hook_event_name: 'UserPromptSubmit', session_id: sessionId, cwd, prompt }, { OMC_MEMORY: '1' });
      expect(result.status).toBe(0);
      expect(consumeUserRequest(rootOf(cwd), sessionId)).toBe(true);
    });

    it('leaves no mark for a question about the past', () => {
      process.env.OMC_MEMORY = '1';
      const cwd = repo();
      runHook({ hook_event_name: 'UserPromptSubmit', session_id: 's-question', cwd, prompt: PAST_PROMPT }, { OMC_MEMORY: '1' });
      expect(consumeUserRequest(rootOf(cwd), 's-question')).toBe(false);
    });

    it('makes no mark without OMC_MEMORY=1', () => {
      const cwd = repo();
      const result = runHook(
        { hook_event_name: 'UserPromptSubmit', session_id: 's-no-switch', cwd, prompt: 'remember that we deploy on Thursday' },
        { OMC_MEMORY_RECALL: 'on' },
      );
      expect(result.status).toBe(0);
      expect(existsSync(userRequestStorePath())).toBe(false);
    });

    it('gives the save reminder at PreCompact with no earlier recall items', () => {
      const cwd = repo();
      const result = runHook({ hook_event_name: 'PreCompact', session_id: 's-reminder', cwd }, { OMC_MEMORY: '1' });
      expect(result.status).toBe(0);
      expect(result.stdout.split('\n')).toContain(SAVE_REMINDER);
    });

    it('withholds the save reminder when OMC_MEMORY_RECALL=off is set beside OMC_MEMORY=1', () => {
      const cwd = repo();
      const result = runHook(
        { hook_event_name: 'PreCompact', session_id: 's-reminder-off', cwd },
        { OMC_MEMORY: '1', OMC_MEMORY_RECALL: 'off' },
      );
      expect(result.stdout.trim()).toBe('');
    });

    it('withholds the reminder and the mark in an off-record session', () => {
      process.env.OMC_MEMORY = '1';
      const cwd = repo();
      const jevDir = join(base, 'jev');
      mkdirSync(join(jevDir, 'off-record'), { recursive: true });
      writeFileSync(join(jevDir, 'off-record', 's-off-record'), '');
      const env = { OMC_MEMORY: '1', OMC_JEV_LOG_DIR: jevDir };
      runHook({ hook_event_name: 'UserPromptSubmit', session_id: 's-off-record', cwd, prompt: 'remember that we deploy on Thursday' }, env);
      expect(consumeUserRequest(rootOf(cwd), 's-off-record')).toBe(false);
      const reminder = runHook({ hook_event_name: 'PreCompact', session_id: 's-off-record', cwd }, env);
      expect(reminder.stdout.trim()).toBe('');
    });

    it('gives no reminder without OMC_MEMORY=1', () => {
      const cwd = repo();
      const result = runHook({ hook_event_name: 'PreCompact', session_id: 's-no-switch-reminder', cwd }, { OMC_MEMORY_RECALL: 'on' });
      expect(result.stdout.trim()).toBe('');
    });

    it('writes nothing of the conversation to disk', () => {
      const cwd = repo();
      const token = 'kalafior-7312';
      const prompt = `remember that the cauliflower release is ${token}`;
      runHook({ hook_event_name: 'UserPromptSubmit', session_id: 's-no-disk', cwd, prompt }, { OMC_MEMORY: '1' });
      runHook({ hook_event_name: 'PreCompact', session_id: 's-no-disk', cwd }, { OMC_MEMORY: '1' });
      expect(filesUnder(base).some((file) => readFileSync(file, 'utf-8').includes(token))).toBe(false);
    });

    it('answers the prompt and leaves a damaged store as it is', () => {
      const cwd = repo();
      const storePath = userRequestStorePath();
      mkdirSync(dirname(storePath), { recursive: true });
      writeFileSync(storePath, 'not json');
      const result = runHook(
        { hook_event_name: 'UserPromptSubmit', session_id: 's-damaged', cwd, prompt: 'remember that we deploy on Thursday' },
        { OMC_MEMORY: '1' },
      );
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toEqual({ continue: true, suppressOutput: true });
      expect(readFileSync(storePath, 'utf-8')).toBe('not json');
    });
  });
});
