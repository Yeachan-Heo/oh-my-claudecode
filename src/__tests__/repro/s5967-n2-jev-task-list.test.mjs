// Audit position D04251 on scripts/lib/jev-task-list.mjs: the sweep of old task lists follows a symlinked lists directory.
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { sweep } from '../../../scripts/lib/jev-task-list.mjs';

const dirs = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('sweep of the task lists', () => {
  it('[D04251] an old session directory behind a symlinked lists directory is not removed', () => {
    const base = mkdtempSync(join(tmpdir(), 's5967-n2-lists-'));
    dirs.push(base);
    const logDir = join(base, 'log');
    const foreign = join(base, 'other-repo', 'lists');
    const oldSession = join(foreign, 'session-old');
    mkdirSync(oldSession, { recursive: true });
    const file = join(oldSession, 'main.json');
    writeFileSync(file, '{}');
    const old = new Date(Date.now() - 8 * 24 * 3600 * 1000);
    utimesSync(file, old, old);
    utimesSync(oldSession, old, old);
    mkdirSync(logDir, { recursive: true });
    symlinkSync(foreign, join(logDir, 'lists'));
    const env = { HOME: base, OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: logDir };
    sweep(env, Date.now());
    expect(existsSync(file)).toBe(true);
  });
});
