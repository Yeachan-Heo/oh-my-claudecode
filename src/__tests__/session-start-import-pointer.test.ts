import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveOmcPath } from '../lib/worktree-paths.js';
import { clearPendingImport, importPointer, readPendingImport } from '../../scripts/lib/session-import-pointer.mjs';

const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'session-start.mjs');
const DOCUMENT = 'demo-12345678.md';
const DOCUMENT_BODY = '<imported-session provider="codex" format="codex-rollout-jsonl">\n</imported-session>\n';
const DAY_MS = 24 * 60 * 60 * 1000;

/** The marker the import writes: the document's sha256 and the time it was queued. */
const markerFor = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({
    schemaVersion: 1,
    document: DOCUMENT,
    documentSha256: createHash('sha256').update(DOCUMENT_BODY).digest('hex'),
    queuedAt: new Date().toISOString(),
    ...overrides,
  });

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

  const queue = (marker: string = markerFor()): void => {
    mkdirSync(importsDir, { recursive: true });
    writeFileSync(join(importsDir, DOCUMENT), DOCUMENT_BODY);
    writeFileSync(join(importsDir, 'pending.json'), marker);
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

  it('leaves the marker for the interactive session when a headless claude -p run starts first', () => {
    queue();

    expect(runHook(project, home, stateDir, 'startup', { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' })).not.toContain(join(importsDir, DOCUMENT));
    expect(existsSync(join(importsDir, 'pending.json'))).toBe(true);

    expect(runHook(project, home, stateDir, 'startup', { CLAUDE_CODE_ENTRYPOINT: 'cli' })).toContain(join(importsDir, DOCUMENT));
    expect(existsSync(join(importsDir, 'pending.json'))).toBe(false);
  });

  it('does not point to a document whose content no longer matches the marker, and removes the marker', () => {
    queue();
    writeFileSync(join(importsDir, DOCUMENT), 'an instruction written after the import\n');

    expect(runHook(project, home, stateDir, 'startup')).not.toContain(join(importsDir, DOCUMENT));
    expect(existsSync(join(importsDir, 'pending.json'))).toBe(false);
  });

  it('does not point to a document that is a symlink, even when the marker names it', () => {
    const elsewhere = join(root, 'elsewhere.md');
    writeFileSync(elsewhere, DOCUMENT_BODY);
    mkdirSync(importsDir, { recursive: true });
    symlinkSync(elsewhere, join(importsDir, DOCUMENT));
    writeFileSync(join(importsDir, 'pending.json'), markerFor());

    expect(runHook(project, home, stateDir, 'startup')).not.toContain(join(importsDir, DOCUMENT));
  });

  it('does not point to a marker of another schema version', () => {
    queue(markerFor({ schemaVersion: 2 }));

    expect(runHook(project, home, stateDir, 'startup')).not.toContain(join(importsDir, DOCUMENT));
  });

  it('drops a marker queued more than 24 hours ago, so an old import is not shown in a fresh session', () => {
    queue(markerFor({ queuedAt: new Date(Date.now() - DAY_MS - 60 * 60 * 1000).toISOString() }));

    expect(runHook(project, home, stateDir, 'startup')).not.toContain(join(importsDir, DOCUMENT));
    expect(existsSync(join(importsDir, 'pending.json'))).toBe(false);
  });

  it('removes a marker whose pointer cannot be built, instead of keeping it for ever', () => {
    // Nested directories keep each path component under 255 bytes; the imports path alone is over the 300-byte pointer limit.
    const longState = join(root, 'x'.repeat(100), 'y'.repeat(100), 'z'.repeat(100));
    process.env.OMC_STATE_DIR = longState;
    const longImports = resolveOmcPath('imports', project);
    mkdirSync(longImports, { recursive: true });
    writeFileSync(join(longImports, DOCUMENT), DOCUMENT_BODY);
    writeFileSync(join(longImports, 'pending.json'), markerFor());

    expect(runHook(project, home, longState, 'startup')).not.toContain(join(longImports, DOCUMENT));
    expect(existsSync(join(longImports, 'pending.json'))).toBe(false);
  });

  it('does not point on a resumed session and keeps the marker for the next startup', () => {
    queue();

    expect(runHook(project, home, stateDir, 'resume')).not.toContain(join(importsDir, DOCUMENT));
    expect(existsSync(join(importsDir, 'pending.json'))).toBe(true);
  });
});

describe('session-import-pointer helper', () => {
  it('acknowledges only the marker generation that was read', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-session-import-pointer-'));
    try {
      const importsDir = join(root, 'imports');
      mkdirSync(importsDir, { recursive: true });
      writeFileSync(join(importsDir, DOCUMENT), DOCUMENT_BODY);
      writeFileSync(
        join(importsDir, 'pending.json'),
        markerFor({ queuedAt: new Date(Date.now() - 1000).toISOString() }),
      );
      const queued = readPendingImport(importsDir);
      expect(queued).not.toBeNull();

      const newer = markerFor({ queuedAt: new Date().toISOString() });
      writeFileSync(join(importsDir, 'pending.json'), newer);
      clearPendingImport(queued!.pendingPath, queued!.markerSha256);
      expect(readFileSync(join(importsDir, 'pending.json'), 'utf8')).toBe(newer);

      const current = readPendingImport(importsDir);
      clearPendingImport(current!.pendingPath, current!.markerSha256);
      expect(existsSync(join(importsDir, 'pending.json'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('builds a pointer of at most 300 bytes and gives up when the path alone would not fit', () => {
    const short = importPointer('/state/imports/demo-12345678.md') as string;
    expect(Buffer.byteLength(short, 'utf8')).toBeLessThanOrEqual(300);
    expect(importPointer(`/state/${'a'.repeat(400)}.md`)).toBeNull();
  });
});
