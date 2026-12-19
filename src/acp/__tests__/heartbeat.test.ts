/**
 * The session heartbeat runs from a timer, where a throw ends the MCP server. A record cut short by a concurrent write must not throw,
 * and a record is written by renaming a complete file over the old one, so no temporary file is left in the sessions directory.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { readSession, saveSession, type SessionRecord } from '../registry.js';
import { beatSession } from '../turn.js';

const OLD = '2000-01-01T00:00:00.000Z';

describe('session heartbeat', () => {
  let cwd = '';
  let sessionsDir = '';
  let record: SessionRecord;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'omc-acp-beat-'));
    mkdirSync(getOmcRoot(cwd), { recursive: true });
    sessionsDir = join(getOmcRoot(cwd), 'state', 'acp', 'sessions');
    record = { id: 'acp-beat-1', alias: 'stub', cwd, mode: 'run', status: 'running', createdAt: OLD, updatedAt: OLD };
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it('rewrites the record with a fresh updatedAt', () => {
    saveSession(record);

    beatSession(cwd, record.id);

    expect(readSession(cwd, record.id)?.updatedAt).not.toBe(OLD);
  });

  it('does not throw when the record is cut short, and leaves the cut record as it was', () => {
    saveSession(record);
    const cut = '{"id":"acp-beat-1",';
    writeFileSync(join(sessionsDir, `${record.id}.json`), cut);

    expect(() => beatSession(cwd, record.id)).not.toThrow();
    expect(readFileSync(join(sessionsDir, `${record.id}.json`), 'utf8')).toBe(cut);
  });

  it('does not throw for a record that does not exist', () => {
    expect(() => beatSession(cwd, 'acp-missing')).not.toThrow();
  });

  it('saves the record by rename: only the record file remains in the sessions directory', () => {
    saveSession(record);

    expect(readdirSync(sessionsDir)).toEqual([`${record.id}.json`]);
    expect(readSession(cwd, record.id)?.id).toBe(record.id);
  });
});
