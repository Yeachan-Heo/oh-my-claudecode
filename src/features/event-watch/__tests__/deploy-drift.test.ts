import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emitWatchEvent, type NotifyLike } from '../emit.js';
import { checkDeployDrift, observeDeployDrift } from '../deploy-drift.js';
import type { WatchEvent } from '../types.js';

let root: string;
let registry: string;
let checkout: string;
let previousOmcHome: string | undefined;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

/** Makes a repository with one commit and returns its HEAD. */
function makeRepo(dir: string, version: string, message: string): string {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'oh-my-claudecode', version }));
  git(dir, ['add', '-A']);
  git(dir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

/** Writes the installed-plugins registry with the one entry the observer reads. */
function writeRegistry(entry: { version: string; gitCommitSha?: string }): void {
  mkdirSync(join(root, 'plugins'), { recursive: true });
  writeFileSync(registry, JSON.stringify({
    version: 2,
    plugins: { 'oh-my-claudecode@omc': [{ scope: 'user', installPath: join(root, 'cache'), ...entry }] },
  }));
}

/** The sink the watcher uses: events go through the id register, then to the fake notification, which delivers them. */
function collector(): { events: WatchEvent[]; emit: (event: WatchEvent) => Promise<'sent' | 'duplicate' | 'undelivered'> } {
  const events: WatchEvent[] = [];
  const notify: NotifyLike = async (event, data) => {
    events.push({ event, eventId: data.eventId, projectName: data.projectName, detail: data.contextSummary });
    return { anySuccess: true };
  };
  return { events, emit: (event) => emitWatchEvent(event, notify) };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-event-watch-drift-'));
  registry = join(root, 'plugins', 'installed_plugins.json');
  checkout = join(root, 'checkout');
  previousOmcHome = process.env.OMC_HOME;
  process.env.OMC_HOME = join(root, 'omc-home');
});

afterEach(() => {
  if (previousOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = previousOmcHome;
  rmSync(root, { recursive: true, force: true });
});

describe('event-watch deploy drift', () => {
  it('reports one deploy-drift when the registered commit differs from the checkout, and nothing for the same pair again', async () => {
    const registered = makeRepo(join(root, 'registered'), '5.10.0', 'commit A');
    makeRepo(checkout, '5.10.0', 'commit B');
    writeRegistry({ version: '5.10.0', gitCommitSha: registered });
    const { events, emit } = collector();

    await observeDeployDrift(checkout, emit, registry);
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe('deploy-drift');
    expect(events[0].detail).toContain('5.10.0');

    await observeDeployDrift(checkout, emit, registry);
    expect(events).toHaveLength(1);
  });

  it('reports unknown without an alarm when the registry gives the same version but no commit', async () => {
    makeRepo(checkout, '5.10.0', 'commit B');
    writeRegistry({ version: '5.10.0' });

    expect((await checkDeployDrift(checkout, registry)).state).toBe('unknown');
    const { events, emit } = collector();
    await observeDeployDrift(checkout, emit, registry);
    expect(events).toEqual([]);
  });

  it('reports drift when the registered version differs from the checkout version', async () => {
    makeRepo(checkout, '5.10.0', 'newer');
    writeRegistry({ version: '5.9.0', gitCommitSha: 'a'.repeat(40) });
    expect((await checkDeployDrift(checkout, registry)).state).toBe('drift');
  });

  it('reads the version and commit the registry records, so a checkout at that commit is in sync', async () => {
    const head = makeRepo(checkout, '5.10.0', 'commit B');
    writeRegistry({ version: '5.10.0', gitCommitSha: head });
    expect((await checkDeployDrift(checkout, registry)).state).toBe('in-sync');
  });
});
