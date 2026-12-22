import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const osPaths = { home: '' };
vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('node:os')>('node:os');
  return { ...actual, homedir: vi.fn(() => osPaths.home) };
});

const suiteParent = resolve(process.env.HOME || '/Users');
const suiteRoot = mkdtempSync(join(suiteParent, 'omc-shared-home-'));
osPaths.home = join(suiteRoot, 'home');
mkdirSync(osPaths.home, { recursive: true });

import { stateTools } from '../state-tools.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';

const stateClearTool = stateTools.find((tool) => tool.name === 'state_clear')!;
const stateStatusTool = stateTools.find((tool) => tool.name === 'state_get_status')!;

const previousCwd = process.cwd();
const previousStateDir = process.env.OMC_STATE_DIR;
let repoA: string;
let repoB: string;

function makeGitRepo(path: string): string {
  mkdirSync(path, { recursive: true });
  execFileSync('git', ['init', '-q', path]);
  return path;
}

beforeEach(() => {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  repoA = makeGitRepo(join(suiteRoot, `repo-a-${suffix}`));
  repoB = makeGitRepo(join(suiteRoot, `repo-b-${suffix}`));
  delete process.env.OMC_STATE_DIR;
  process.chdir(repoA);
  clearWorktreeCache();
});

afterEach(() => {
  process.chdir(previousCwd);
  if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previousStateDir;
  clearWorktreeCache();
});

afterAll(() => rmSync(suiteRoot, { recursive: true, force: true }));

describe('shared ~/.omc converged state and broad clears', () => {
  it('keeps ralph state of other projects in ~/.omc out of this project clears and status', async () => {
    const sharedLegacy = join(osPaths.home, '.omc', 'state', 'ralph-state.json');
    const sharedSession = join(osPaths.home, '.omc', 'state', 'sessions', 'sess-b', 'ralph-state.json');
    mkdirSync(dirname(sharedSession), { recursive: true });
    writeFileSync(sharedLegacy, JSON.stringify({ active: true, project_path: repoB }));
    writeFileSync(sharedSession, JSON.stringify({ active: true, project_path: repoB, _meta: { sessionId: 'sess-b' } }));

    const status = await stateStatusTool.handler({ mode: 'ralph', workingDirectory: repoA });
    expect(status.content[0].text).not.toMatch(/Active:\*\* Yes/);

    await stateClearTool.handler({ mode: 'ralph', workingDirectory: repoA });
    expect(existsSync(sharedLegacy)).toBe(true);
    expect(existsSync(sharedSession)).toBe(true);

    await stateClearTool.handler({ mode: 'ralph', workingDirectory: repoA, session_id: 'sess-a' });
    expect(existsSync(sharedLegacy)).toBe(true);
    expect(existsSync(sharedSession)).toBe(true);
  });

  it('clears working-directory-local legacy state in a broad clear when OMC_STATE_DIR is set', async () => {
    process.env.OMC_STATE_DIR = join(suiteRoot, 'central');
    const localAutopilot = join(repoA, '.omc', 'state', 'autopilot-state.json');
    const localRalph = join(repoA, '.omc', 'ralph-state.json');
    mkdirSync(dirname(localAutopilot), { recursive: true });
    writeFileSync(localAutopilot, JSON.stringify({ active: true }));
    writeFileSync(localRalph, JSON.stringify({ active: true }));

    const autopilot = await stateClearTool.handler({ mode: 'autopilot', workingDirectory: repoA });
    expect(autopilot.content[0].text).not.toContain('No state found to clear');
    expect(existsSync(localAutopilot)).toBe(false);

    const ralph = await stateClearTool.handler({ mode: 'ralph', workingDirectory: repoA });
    expect(ralph.content[0].text).not.toContain('No state found to clear');
    expect(existsSync(localRalph)).toBe(false);
  });
});
