import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'fs';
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

/** A shell's gh host, gh config or fleet settings would change every repo key and limit: each test starts without them. */
let savedEnv: NodeJS.ProcessEnv = {};

beforeEach(() => {
  savedEnv = { ...process.env };
  for (const name of Object.keys(process.env)) {
    if (name === 'GH_HOST' || name === 'GH_CONFIG_DIR' || name.startsWith('OMC_FLEET')) delete process.env[name];
  }
});

afterEach(() => {
  for (const name of Object.keys(process.env)) {
    if (!(name in savedEnv)) delete process.env[name];
  }
  Object.assign(process.env, savedEnv);
});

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
      stdout: args[0] === 'api' ? '[[]]' : args[0] === 'label' && args[1] === 'list' ? JSON.stringify(labels) : '',
      stderr: '',
    }));

    await run('record', '--repo', 'o/r', '--pr', '5', '--round', '1', '--verdict', 'progress');

    expect(process.exitCode).toBeUndefined();
    expect(logs).toEqual(['recorded round 1 for o/r#5: 1 rounds, 0 failed in a row']);
    const calls = vi.mocked(defaultGhRunner).mock.calls.map(([args]) => {
      const at = args.indexOf('--hostname');
      return (at === -1 ? args : [...args.slice(0, at), ...args.slice(at + 2)]).slice(0, 2).join(' ');
    });
    expect(calls).toEqual(['api --paginate', 'label create', 'label create', 'pr edit']);
    expect(vi.mocked(defaultGhRunner).mock.calls[0][0].slice(0, 3)).toEqual(['api', '--hostname', 'github.com']);
    const registry = JSON.parse(readFileSync(join(getOmcRoot(repo), 'state', 'pr-fleet.json'), 'utf8'));
    expect(registry.prs['github.com/o/r#5']).toMatchObject({ repo: 'github.com/o/r', pr: 5, rounds: 1, lastVerdict: 'progress', takeover: true });
  });

  it('anchors the registry at the worktree root when run from a subdirectory', async () => {
    process.env.OMC_FLEET = '1';
    vi.mocked(defaultGhRunner).mockImplementation((args: string[]) => ({ status: 0, stdout: args[0] === 'api' ? '[[]]' : '', stderr: '' }));
    mkdirSync(join(repo, 'src'));
    process.chdir(join(repo, 'src'));

    await run('record', '--repo', 'o/r', '--pr', '5', '--round', '1', '--verdict', 'progress');

    expect(process.exitCode).toBeUndefined();
    expect(existsSync(join(getOmcRoot(repo), 'state', 'pr-fleet.json'))).toBe(true);
  });

  it('escalates a PR at OMC_FLEET_MAX_ROUNDS and tells babysit to stop the loop', async () => {
    process.env.OMC_FLEET = '1';
    process.env.OMC_FLEET_MAX_ROUNDS = '1';
    try {
      vi.mocked(defaultGhRunner).mockImplementation((args: string[]) => ({
        status: 0,
        stdout: args[0] === 'api' ? '[[]]' : args[0] === 'pr' && args[1] === 'view' ? '{"comments":[]}' : '',
        stderr: '',
      }));

      await run('record', '--repo', 'o/r', '--pr', '5', '--round', '1', '--verdict', 'progress');

      expect(logs).toEqual([
        'recorded round 1 for o/r#5: 1 rounds, 0 failed in a row; escalated to a human (omc:needs-human), stop the loop',
      ]);
      const calls = vi.mocked(defaultGhRunner).mock.calls.map(([args]) => args.slice(0, 2).join(' '));
      expect(calls).toContain('pr comment');
    } finally {
      delete process.env.OMC_FLEET_MAX_ROUNDS;
    }
  });

  it('lists the PRs under takeover as JSON with --json', async () => {
    process.env.OMC_FLEET = '1';
    vi.mocked(defaultGhRunner).mockImplementation((args: string[]) => ({
      status: 0,
      stdout: args[0] === 'api' && args.includes('graphql')
        ? JSON.stringify([{ data: { repository: { pullRequests: { nodes: (args.find((arg) => arg.startsWith('query=')) ?? '').includes('omc:needs-human')
          ? []
          : [{ number: 5, title: 'Fix', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] } }] } } } }])
        : '',
      stderr: '',
    }));

    await run('list', '--repo', 'o/r', '--json');

    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(logs[0])).toEqual([{ repo: 'github.com/o/r', pr: 5, title: 'Fix', state: 'idle' }]);
  });

  it('escapes a bidi control in a PR title that list prints as text', async () => {
    process.env.OMC_FLEET = '1';
    vi.mocked(defaultGhRunner).mockImplementation((args: string[]) => ({
      status: 0,
      stdout: args[0] === 'api' && args.includes('graphql')
        ? JSON.stringify([{ data: { repository: { pullRequests: { nodes: (args.find((arg) => arg.startsWith('query=')) ?? '').includes('omc:needs-human')
          ? []
          : [{ number: 5, title: 'fix \u202Egnp', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] } }] } } } }])
        : '',
      stderr: '',
    }));

    await run('list', '--repo', 'o/r');

    expect(process.exitCode).toBeUndefined();
    expect(logs).toEqual(['github.com/o/r#5\tidle\tfix \\u202egnp']);
  });

  it('escapes a bidi control in a PR title that list prints as JSON', async () => {
    process.env.OMC_FLEET = '1';
    vi.mocked(defaultGhRunner).mockImplementation((args: string[]) => ({
      status: 0,
      stdout: args[0] === 'api' && args.includes('graphql')
        ? JSON.stringify([{ data: { repository: { pullRequests: { nodes: (args.find((arg) => arg.startsWith('query=')) ?? '').includes('omc:needs-human')
          ? []
          : [{ number: 5, title: 'fix \u202Egnp', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] } }] } } } }])
        : '',
      stderr: '',
    }));

    await run('list', '--repo', 'o/r', '--json');

    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(logs[0])).toEqual([{ repo: 'github.com/o/r', pr: 5, title: 'fix \\u202egnp', state: 'idle' }]);
  });

  it('says that a round is not recorded when another state root escalated the stop', async () => {
    process.env.OMC_FLEET = '1';
    vi.mocked(defaultGhRunner).mockImplementation((args: string[]) => {
      const path = args[args.length - 1];
      if (args[0] === 'api' && path.includes('/labels')) {
        return { status: 0, stdout: '[[{"name":"omc:takeover"},{"name":"omc:needs-human"}]]', stderr: '' };
      }
      if (args[0] === 'api') return { status: 0, stdout: '[[]]', stderr: '' };
      if (args[0] === 'pr' && args[1] === 'view') return { status: 0, stdout: '{"comments":[]}', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    });

    await run('record', '--repo', 'o/r', '--pr', '5', '--round', '1', '--verdict', 'progress');

    expect(process.exitCode).toBeUndefined();
    expect(logs).toEqual([expect.stringContaining('round not recorded for o/r#5: the stop was adopted from another state root;')]);
    const registry = JSON.parse(readFileSync(join(getOmcRoot(repo), 'state', 'pr-fleet.json'), 'utf8'));
    expect(registry.prs['github.com/o/r#5']).toMatchObject({ rounds: 0, needsHumanAt: expect.any(String) });
  });

  it('resolves the repository from gh when list has no --repo', async () => {
    process.env.OMC_FLEET = '1';
    vi.mocked(defaultGhRunner).mockImplementation((args: string[]) => {
      if (args[0] === 'repo') return { status: 0, stdout: '{"nameWithOwner":"o/r","url":"https://github.com/o/r"}', stderr: '' };
      const nodes = (args.find((arg) => arg.startsWith('query=')) ?? '').includes('omc:needs-human')
        ? []
        : [{ number: 5, title: 'Fix', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] } }];
      return {
        status: 0,
        stdout: JSON.stringify([{ data: { repository: { pullRequests: { nodes } } } }]),
        stderr: '',
      };
    });

    await run('list');

    expect(logs).toEqual(['github.com/o/r#5\tidle\tFix']);
    expect(vi.mocked(defaultGhRunner).mock.calls[0][0]).toEqual(['repo', 'view', '--json', 'nameWithOwner,url']);
  });

  it('reports an empty sweep and releases nothing when no takeover is stopped', async () => {
    process.env.OMC_FLEET = '1';
    vi.mocked(defaultGhRunner).mockImplementation(() => ({
      status: 0,
      stdout: JSON.stringify([{ data: { repository: { pullRequests: { nodes: [] } } } }]),
      stderr: '',
    }));

    await run('sweep', '--repo', 'o/r');

    expect(logs).toEqual(['no takeover to release in github.com/o/r']);
    expect(process.exitCode).toBeUndefined();
  });

  it('re-arms a PR after a record and resets its round counts', async () => {
    process.env.OMC_FLEET = '1';
    vi.mocked(defaultGhRunner).mockImplementation((args: string[]) => ({
      status: 0,
      stdout: args[0] === 'api' ? '[[]]' : args[0] === 'pr' && args[1] === 'view' ? '{"comments":[]}' : '',
      stderr: '',
    }));
    await run('record', '--repo', 'o/r', '--pr', '5', '--round', '1', '--verdict', 'progress');

    await run('rearm', '--repo', 'o/r', '--pr', '5');

    expect(process.exitCode).toBeUndefined();
    expect(logs).toEqual(['re-armed o/r#5: omc:needs-human removed, omc:takeover restored, rounds reset to 0']);
    const registry = JSON.parse(readFileSync(join(getOmcRoot(repo), 'state', 'pr-fleet.json'), 'utf8'));
    expect(registry.prs['github.com/o/r#5']).toMatchObject({ rounds: 0, takeover: true, needsHumanAt: null });
  });
});
