/**
 * Sub-step b: memory snapshots (retention, verification, restore, status and the session-start launch).
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryBackupListCommand, memoryBackupRunCommand, memoryBackupStatusCommand, memoryRestoreCommand } from '../../../cli/commands/memory-backup.js';
import { parseBackup } from '../../backup/format.js';
import { writePage } from '../../../hooks/wiki/storage.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { startMemoryBackupInBackground } from '../../../../scripts/lib/memory-session-launch.mjs';
import { note, tempDir, writeProjectMemory, writeText } from './test-helpers.js';

const HOUR = 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 18, 12, 0, 0);

function wikiPage(filename: string, content: string) {
  return {
    filename,
    frontmatter: {
      title: filename, tags: [], created: '2026-12-01T00:00:00.000Z', updated: '2026-12-01T00:00:00.000Z',
      sources: [], links: [], category: 'reference' as const, confidence: 'high' as const, schemaVersion: 1,
    },
    content,
  };
}

describe('omc memory backup', () => {
  let project: string;
  let omcRoot: string;
  let logged: string[];
  let errored: string[];
  const env = { OMC_MEMORY_BACKUP: '1' } as NodeJS.ProcessEnv;

  const snapshotDir = () => join(omcRoot, 'backups', 'memory');
  const at = (minutes: number) => new Date(T0 + minutes * 60_000);

  beforeEach(async () => {
    project = tempDir('omc-backup-project-');
    omcRoot = getOmcRoot(project);
    await writeProjectMemory(project, [note('first note')]);
    writeText(join(project, '.omc', 'skills', 'review.md'), 'skill v1\n');
    writePage(project, wikiPage('alpha.md', 'alpha v1\n'));
    logged = [];
    errored = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errored.push(args.map(String).join(' ')); });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps the 7 newest snapshots by default and removes the oldest', async () => {
    for (let i = 0; i < 8; i++) {
      expect(await memoryBackupRunCommand({ project, env, now: at(i) })).toBe(0);
    }
    const names = readdirSync(snapshotDir());
    expect(names).toHaveLength(7);
    expect(names).not.toContain(`${at(0).toISOString().replace(/[:.]/g, '-')}.ndjson`);
    expect(names).toContain(`${at(7).toISOString().replace(/[:.]/g, '-')}.ndjson`);
  });

  it('marks a snapshot with one changed byte as BAD in list', async () => {
    for (let i = 0; i < 2; i++) await memoryBackupRunCommand({ project, env, now: at(i) });
    const newest = readdirSync(snapshotDir()).sort().at(-1)!;
    const file = join(snapshotDir(), newest);
    writeFileSync(file, readFileSync(file, 'utf8').replace(/"chain_sha256":"([0-9a-f])/, (_match, c: string) => `"chain_sha256":"${c === '0' ? '1' : '0'}`));

    logged.length = 0;
    expect(await memoryBackupListCommand({ project, env })).toBe(0);
    expect(logged.join('\n')).toContain(`${newest.replace(/\.ndjson$/, '')} BAD`);
  });

  it('restores the snapshot state and first saves the state before the restore as pre-restore', async () => {
    await memoryBackupRunCommand({ project, env, now: at(0) });
    const snapshot = readdirSync(snapshotDir()).find((name) => !name.startsWith('pre-restore'))!;
    const ts = snapshot.replace(/\.ndjson$/, '');

    writeText(join(project, '.omc', 'skills', 'review.md'), 'skill v2\n');
    writePage(project, wikiPage('extra.md', 'added after the snapshot\n'));

    expect(await memoryRestoreCommand(ts, { project, env, now: at(5) })).toBe(0);
    expect(readFileSync(join(project, '.omc', 'skills', 'review.md'), 'utf8')).toBe('skill v1\n');
    expect(existsSync(join(omcRoot, 'wiki', 'extra.md'))).toBe(false);

    const preName = readdirSync(snapshotDir()).find((name) => name.startsWith('pre-restore-'))!;
    const pre = parseBackup(readFileSync(join(snapshotDir(), preName), 'utf8'));
    const preFiles = new Map(pre.files.map((file) => [file.path, file.data.toString('utf8')]));
    expect(preFiles.get('skills/review.md')).toBe('skill v2\n');
    expect(preFiles.has('wiki/extra.md')).toBe(true);
  });

  it('reports status 1 when the newest snapshot is older than two intervals (49 h)', async () => {
    await memoryBackupRunCommand({ project, env, now: at(0) });
    expect(await memoryBackupStatusCommand({ project, env, now: at(60) })).toBe(0);
    expect(await memoryBackupStatusCommand({ project, env, now: new Date(T0 + 49 * HOUR) })).toBe(1);
  });

  it('starts one detached background backup at session start when the newest snapshot is 25 h old, and none at 1 h', async () => {
    await memoryBackupRunCommand({ project, env, now: new Date(T0 - 25 * HOUR) });
    const spawned: unknown[][] = [];
    const spawn = (...args: unknown[]) => { spawned.push(args); return { on: () => {}, unref: () => {} }; };
    const sessionEnv = { OMC_MEMORY_BACKUP: '1' };

    expect(startMemoryBackupInBackground({ projectRoot: project, omcRoot, env: sessionEnv, now: T0, spawn })).toBe(true);
    expect(spawned).toHaveLength(1);

    const fresh = tempDir('omc-backup-fresh-');
    const freshRoot = getOmcRoot(fresh);
    await memoryBackupRunCommand({ project: fresh, env, now: new Date(T0 - HOUR) });
    spawned.length = 0;
    expect(startMemoryBackupInBackground({ projectRoot: fresh, omcRoot: freshRoot, env: sessionEnv, now: T0, spawn })).toBe(false);
    expect(spawned).toHaveLength(0);
  });
});
