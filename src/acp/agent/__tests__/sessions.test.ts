import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { type AgentSessionRecord, findAgentSession, saveAgentSession } from '../sessions.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'omc-acp-store-'));
  // A temp directory has no state of its own; pin the state root so the store stays under the test directory.
  vi.stubEnv('OMC_STATE_DIR', cwd);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const record = (id: string): AgentSessionRecord => ({
  id,
  cwd,
  sdkSessionId: `sdk-${id}`,
  createdAt: '2026-12-20T00:00:00.000Z',
  updatedAt: '2026-12-20T00:00:00.000Z',
});

describe('agent session store (06.4)', () => {
  it('a damaged store is kept as a .bad copy, and the next save starts a new store', () => {
    saveAgentSession(record('a'));
    const file = join(getOmcRoot(cwd), 'state', 'acp', 'agent-sessions.json');
    writeFileSync(file, '{"a": {"id"');

    expect(findAgentSession(cwd, 'a')).toBeUndefined();
    expect(readFileSync(`${file}.bad`, 'utf8')).toBe('{"a": {"id"');

    saveAgentSession(record('b'));
    expect(findAgentSession(cwd, 'b')).toMatchObject({ id: 'b', sdkSessionId: 'sdk-b' });
  });

  it('keeps the store at the repository root when the working directory is a subdirectory of it', () => {
    // Without OMC_STATE_DIR the state of a repository sits in its .omc: a session saved from a subdirectory must go there too.
    vi.stubEnv('OMC_STATE_DIR', '');
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'omc-acp-repo-')));
    execFileSync('git', ['init', '-q', repo], { stdio: 'ignore' });
    const sub = join(repo, 'packages', 'app');
    mkdirSync(sub, { recursive: true });

    saveAgentSession({ ...record('c'), cwd: sub });

    expect(existsSync(join(repo, '.omc', 'state', 'acp', 'agent-sessions.json'))).toBe(true);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
    expect(findAgentSession(sub, 'c')).toMatchObject({ id: 'c', cwd: sub });
  });
});
