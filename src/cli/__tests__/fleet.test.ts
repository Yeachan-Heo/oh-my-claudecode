import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultGhRunner } from '../../factory/map-ingest.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { fleetCommand } from '../commands/fleet.js';

vi.mock('../../factory/map-ingest.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../factory/map-ingest.js')>()),
  defaultGhRunner: vi.fn(),
}));

const SWITCH_HINT = 'omc fleet is off. Set OMC_FLEET=1 to enable it (default off).';

describe('omc fleet', () => {
  let repo: string;
  let previousCwd: string;
  let logs: string[];
  let errors: string[];

  async function run(...args: string[]): Promise<void> {
    logs = [];
    errors = [];
    await fleetCommand().parseAsync(['node', 'fleet', ...args]);
  }

  beforeEach(() => {
    previousCwd = process.cwd();
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'omc-fleet-cli-')));
    execFileSync('git', ['init', '-q'], { cwd: repo });
    process.chdir(repo);
    delete process.env.OMC_FLEET;
    process.exitCode = undefined;
    vi.mocked(defaultGhRunner).mockReset();
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.OMC_FLEET;
    process.exitCode = undefined;
    process.chdir(previousCwd);
    rmSync(repo, { recursive: true, force: true });
  });

  it('prints the switch hint, exits 1 and calls no gh for every subcommand while OMC_FLEET is unset', async () => {
    const subcommands = [
      ['record', '--repo', 'o/r', '--pr', '5', '--round', '1', '--verdict', 'progress'],
      ['rearm', '--repo', 'o/r', '--pr', '5'],
      ['list', '--repo', 'o/r'],
      ['sweep', '--repo', 'o/r'],
    ];
    for (const args of subcommands) {
      process.exitCode = undefined;
      await run(...args);
      expect(errors.join('\n')).toContain(SWITCH_HINT);
      expect(process.exitCode).toBe(1);
    }
    expect(defaultGhRunner).not.toHaveBeenCalled();
    expect(logs).toEqual([]);
  });

  it('refuses a PR number of 0 and an unknown verdict with exit 1, before any gh call', async () => {
    process.env.OMC_FLEET = '1';

    await run('record', '--repo', 'o/r', '--pr', '0', '--round', '1', '--verdict', 'progress');
    expect(errors.join('\n')).toContain('--pr must be a positive integer, got "0"');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await run('record', '--repo', 'o/r', '--pr', '5', '--round', '1', '--verdict', 'bogus');
    expect(errors.join('\n')).toContain('--verdict must be one of progress, waiting, ready, blocked, failed');
    expect(process.exitCode).toBe(1);

    expect(defaultGhRunner).not.toHaveBeenCalled();
  });

  it('records a round through gh and writes the registry under the resolved state directory when OMC_FLEET=1', async () => {
    process.env.OMC_FLEET = '1';
    const labels = [{ name: 'omc:takeover' }, { name: 'omc:needs-human' }];
    vi.mocked(defaultGhRunner).mockImplementation((args: string[]) => ({
      status: 0,
      stdout: args[0] === 'label' && args[1] === 'list' ? JSON.stringify(labels) : '',
      stderr: '',
    }));

    await run('record', '--repo', 'o/r', '--pr', '5', '--round', '1', '--verdict', 'progress');

    expect(process.exitCode).toBeUndefined();
    expect(logs).toEqual(['recorded round 1 for o/r#5: 1 rounds, 0 failed in a row']);
    const calls = vi.mocked(defaultGhRunner).mock.calls.map(([args]) => args.slice(0, 2).join(' '));
    expect(calls).toEqual(['label list', 'pr edit']);
    const registry = JSON.parse(readFileSync(join(getOmcRoot(repo), 'state', 'pr-fleet.json'), 'utf8'));
    expect(registry.prs['o/r#5']).toMatchObject({ repo: 'o/r', pr: 5, rounds: 1, lastVerdict: 'progress', takeover: true });
  });
});
