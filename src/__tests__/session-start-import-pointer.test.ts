import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveOmcPath } from '../lib/worktree-paths.js';
import { importPointer } from '../../scripts/lib/session-import-pointer.mjs';

const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'session-start.mjs');
const DOCUMENT = 'demo-12345678.md';

function runHook(project: string, home: string, stateDir: string, source: string, extraEnv: Record<string, string> = {}): string {
  const stdout = execFileSync(process.execPath, [HOOK], {
    input: JSON.stringify({ hook_event_name: 'SessionStart', source, session_id: 'import-pointer', cwd: project }),
    encoding: 'utf-8',
    // Only the names the hook needs: a variable of the shell that runs the tests (OMC_TEAM_WORKER, the config dir, an
    // entrypoint) must not change what this test sees.
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      USERPROFILE: home,
      XDG_STATE_HOME: join(home, '.local', 'state'),
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      OMC_NOTIFY: '0',
      OMC_STATE_DIR: stateDir,
      NODE_ENV: 'test',
      ...extraEnv,
    },
    timeout: 15000,
  });
  const parsed = JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext?: string } };
  return parsed.hookSpecificOutput?.additionalContext || '';
}

describe('session start points to a queued import', () => {
  let root: string;
  let project: string;
  let home: string;
  let stateDir: string;
  let importsDir: string;
  let previousStateDir: string | undefined;

  const queue = (): void => {
    mkdirSync(importsDir, { recursive: true });
    writeFileSync(join(importsDir, DOCUMENT), '<imported-session provider="codex" format="codex-rollout-jsonl">\n</imported-session>\n');
    writeFileSync(join(importsDir, 'pending.json'), JSON.stringify({ schemaVersion: 1, document: DOCUMENT }));
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-session-start-import-'));
    project = join(root, 'app');
    home = join(root, 'home');
    stateDir = join(root, 'state');
    // A plain directory is a no-workspace session, which SessionStart answers before this step; a repository is a workspace.
    mkdirSync(project, { recursive: true });
    execFileSync('git', ['init', '-q', project]);
    mkdirSync(home, { recursive: true });
    previousStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateDir;
    importsDir = resolveOmcPath('imports', project);
  });

  afterEach(() => {
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    rmSync(root, { recursive: true, force: true });
  });

  it('points to the document once at startup, under OMC_STATE_DIR, and removes the marker after it is shown', () => {
    queue();

    const context = runHook(project, home, stateDir, 'startup');

    expect(context).toContain(join(importsDir, DOCUMENT));
    expect(context).toContain('Read');
    expect(existsSync(join(importsDir, 'pending.json'))).toBe(false);
  });

  it('does not point to the same import on the next start', () => {
    queue();
    runHook(project, home, stateDir, 'startup');

    expect(runHook(project, home, stateDir, 'startup')).not.toContain(join(importsDir, DOCUMENT));
  });

  it('keeps the marker when the context budget leaves no room for the pointer, and points on the next start', () => {
    queue();

    expect(runHook(project, home, stateDir, 'startup', { OMC_SESSION_START_CONTEXT_BUDGET: '50' })).not.toContain(
      join(importsDir, DOCUMENT),
    );
    expect(existsSync(join(importsDir, 'pending.json'))).toBe(true);

    expect(runHook(project, home, stateDir, 'startup')).toContain(join(importsDir, DOCUMENT));
    expect(existsSync(join(importsDir, 'pending.json'))).toBe(false);
  });

  it('leaves the marker for the top-level session when a team worker starts first', () => {
    queue();

    expect(runHook(project, home, stateDir, 'startup', { OMC_TEAM_WORKER: 'worker-1' })).not.toContain(join(importsDir, DOCUMENT));
    expect(existsSync(join(importsDir, 'pending.json'))).toBe(true);

    expect(runHook(project, home, stateDir, 'startup')).toContain(join(importsDir, DOCUMENT));
    expect(existsSync(join(importsDir, 'pending.json'))).toBe(false);
  });

  it('points to the document even when the shell that starts the hook has OMC_TEAM_WORKER set', () => {
    queue();
    const previousWorker = process.env.OMC_TEAM_WORKER;
    process.env.OMC_TEAM_WORKER = 'leaked-from-shell';
    try {
      expect(runHook(project, home, stateDir, 'startup')).toContain(join(importsDir, DOCUMENT));
    } finally {
      if (previousWorker === undefined) delete process.env.OMC_TEAM_WORKER;
      else process.env.OMC_TEAM_WORKER = previousWorker;
    }
    expect(existsSync(join(importsDir, 'pending.json'))).toBe(false);
  });

  it('leaves the marker for the interactive session when a headless claude -p run starts first', () => {
    queue();

    expect(runHook(project, home, stateDir, 'startup', { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' })).not.toContain(join(importsDir, DOCUMENT));
    expect(existsSync(join(importsDir, 'pending.json'))).toBe(true);

    expect(runHook(project, home, stateDir, 'startup', { CLAUDE_CODE_ENTRYPOINT: 'cli' })).toContain(join(importsDir, DOCUMENT));
    expect(existsSync(join(importsDir, 'pending.json'))).toBe(false);
  });

  it('does not point on a resumed session and keeps the marker for the next startup', () => {
    queue();

    expect(runHook(project, home, stateDir, 'resume')).not.toContain(join(importsDir, DOCUMENT));
    expect(existsSync(join(importsDir, 'pending.json'))).toBe(true);
  });
});

describe('session-import-pointer helper', () => {
  it('builds a pointer of at most 300 bytes and gives up when the path alone would not fit', () => {
    const short = importPointer('/state/imports/demo-12345678.md') as string;
    expect(Buffer.byteLength(short, 'utf8')).toBeLessThanOrEqual(300);
    expect(importPointer(`/state/${'a'.repeat(400)}.md`)).toBeNull();
  });
});
