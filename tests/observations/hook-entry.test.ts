import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startObserverInBackground } from '../../scripts/lib/observer-launch.mjs';
import { closeEvents, insertObservation, openEvents, pendingEvents } from '../../scripts/lib/observation-store.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';

// The hook scripts run as real processes, with a payload on stdin and the environment of the test: the sandbox home and
// the observation switch only.
const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts');

function runHook(script: string, payload: Record<string, unknown>, env: Record<string, string>): string {
  const result = spawnSync(process.execPath, [join(SCRIPTS, script)], {
    input: JSON.stringify(payload),
    env: { PATH: process.env.PATH ?? '', ...env },
    encoding: 'utf8',
    timeout: 20_000,
  });
  return result.stdout;
}

describe('observation hooks as processes', () => {
  let root: string;
  let home: string;
  let proj: string;
  const savedStateDir = process.env.OMC_STATE_DIR;

  beforeEach(() => {
    delete process.env.OMC_STATE_DIR;
    root = mkdtempSync(join(tmpdir(), 'omc-hook-entry-'));
    home = join(root, 'home');
    proj = join(root, 'proj');
    mkdirSync(home);
    mkdirSync(proj);
  });

  afterEach(() => {
    if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = savedStateDir;
    rmSync(root, { recursive: true, force: true });
  });

  it('capture stores the row of a Bash call in the events database of the project', async () => {
    runHook('observation-capture.mjs', {
      session_id: 's1',
      tool_name: 'Bash',
      tool_input: { command: 'npm test' },
      tool_response: { stdout: 'boom', stderr: '', interrupted: false, isImage: false },
      cwd: proj,
    }, { OMC_OBSERVATIONS: '1', HOME: home });

    const db = openEvents(await resolveOmcStateRoot(proj), { create: false })!;
    try {
      expect(pendingEvents(db, 's1', 10)).toEqual([expect.objectContaining({ command: 'npm test', exit_code: null, result_tail: 'boom' })]);
    } finally {
      closeEvents(db);
    }
  });

  it('memory bridge adds the observation index to a read under CLAUDE_CONFIG_DIR', async () => {
    const config = join(root, 'claude-config');
    const db = openEvents(await resolveOmcStateRoot(proj))!;
    try {
      insertObservation(db, 's1', 1000, { type: 'decision', title: 'auth token rotation', narrative: '', files: '', concepts: '' });
    } finally {
      closeEvents(db);
    }

    const out = runHook('memory-bridge-pretool.mjs', {
      tool_name: 'Read',
      tool_input: { file_path: join(config, 'projects', '-proj', 'memory', 'MEMORY.md') },
      cwd: proj,
    }, { OMC_OBSERVATIONS: '1', HOME: home, CLAUDE_CONFIG_DIR: config });

    expect(out).toContain('<observation-evidence>');
    expect(out).toContain('auth token rotation');
  });

  it('memory bridge adds the observation index to a read under the default ~/.claude', async () => {
    const db = openEvents(await resolveOmcStateRoot(proj))!;
    try {
      insertObservation(db, 's1', 1000, { type: 'decision', title: 'auth token rotation', narrative: '', files: '', concepts: '' });
    } finally {
      closeEvents(db);
    }

    const out = runHook('memory-bridge-pretool.mjs', {
      tool_name: 'Read',
      tool_input: { file_path: join(home, '.claude', 'projects', '-proj', 'memory', 'MEMORY.md') },
      cwd: proj,
    }, { OMC_OBSERVATIONS: '1', HOME: home });

    expect(out).toContain('auth token rotation');
  });

  it('starts no observer without the switch or inside an observer child', () => {
    expect(startObserverInBackground({ directory: proj, env: {} })).toBe(false);
    expect(startObserverInBackground({ directory: proj, env: { OMC_OBSERVATIONS: '1', OMC_HOOK_BACKGROUND_CHILD: '1' } })).toBe(false);
  });
});
