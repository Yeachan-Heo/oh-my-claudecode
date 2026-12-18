import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emitWatchEvent, type NotifyLike } from '../emit.js';
import { checkDeployDrift, observeDeployDrift } from '../deploy-drift.js';
import type { WatchEvent } from '../types.js';

let root: string;
let cacheRoot: string;
let checkout: string;
let previousOmcHome: string | undefined;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function makeRepo(dir: string, version: string, message: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'oh-my-claudecode', version }));
  git(dir, ['add', '-A']);
  git(dir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
}

/** The sink the watcher uses: events go through the id register, then to the fake notification. */
function collector(): { events: WatchEvent[]; emit: (event: WatchEvent) => Promise<unknown> } {
  const events: WatchEvent[] = [];
  const notify: NotifyLike = async (event, data) => {
    events.push({ event, eventId: data.eventId, projectName: data.projectName, detail: data.contextSummary });
    return null;
  };
  return { events, emit: (event) => emitWatchEvent(event, notify) };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-event-watch-drift-'));
  cacheRoot = join(root, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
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
  it('reports one deploy-drift when the cached plugin commit differs from the checkout, and nothing for the same pair again', async () => {
    makeRepo(join(cacheRoot, '5.10.0'), '5.10.0', 'commit A');
    makeRepo(checkout, '5.10.0', 'commit B');
    const { events, emit } = collector();

    await observeDeployDrift(checkout, emit, cacheRoot);
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe('deploy-drift');
    expect(events[0].detail).toContain('5.10.0');

    await observeDeployDrift(checkout, emit, cacheRoot);
    expect(events).toHaveLength(1);
  });

  it('reports unknown without an alarm when the cached plugin is not a git repository', async () => {
    mkdirSync(join(cacheRoot, '5.10.0'), { recursive: true });
    writeFileSync(join(cacheRoot, '5.10.0', 'package.json'), JSON.stringify({ version: '5.10.0' }));
    makeRepo(checkout, '5.10.0', 'commit B');

    expect((await checkDeployDrift(checkout, cacheRoot)).state).toBe('unknown');
    const { events, emit } = collector();
    await observeDeployDrift(checkout, emit, cacheRoot);
    expect(events).toEqual([]);
  });

  it('reports drift when the cached version differs from the checkout version', async () => {
    makeRepo(join(cacheRoot, '5.9.0'), '5.9.0', 'older');
    makeRepo(checkout, '5.10.0', 'newer');
    expect((await checkDeployDrift(checkout, cacheRoot)).state).toBe('drift');
  });
});
