import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runEventWatch } from '../../../cli/commands/event-watch.js';
import { githubWebhookEvent, createGithubState, observeGithub } from '../github.js';
import { FatalWatchError, type WatchEvent } from '../types.js';

const FAKE_GH = `#!/bin/sh
if [ -f "$FAKE_GH_DIR/fail" ]; then
  echo "To get started with GitHub CLI, please run: gh auth login" >&2
  exit 4
fi
case "$*" in
  *--json*)
    case "$*" in
      *"--json number,state,title,createdAt,updatedAt,closedAt"*|*"--json databaseId,status,conclusion,startedAt"*) ;;
      *) echo "Unknown JSON field" >&2; exit 1 ;;
    esac ;;
esac
case "$1" in
  pr) cat "$FAKE_GH_DIR/pr.json" ;;
  run) cat "$FAKE_GH_DIR/run.json" ;;
  auth) exit 0 ;;
  *) exit 2 ;;
esac
`;

let root: string;
let fakeDir: string;
let previousPath: string | undefined;
let previousOmcHome: string | undefined;
let previousOmcEventWatch: string | undefined;

function writeGh(pr: unknown, run: unknown): void {
  writeFileSync(join(fakeDir, 'pr.json'), JSON.stringify(pr));
  writeFileSync(join(fakeDir, 'run.json'), JSON.stringify(run));
}

function collector(): { events: WatchEvent[]; emit: (event: WatchEvent) => Promise<'sent'> } {
  const events: WatchEvent[] = [];
  return { events, emit: async (event) => { events.push(event); return 'sent'; } };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-event-watch-gh-'));
  fakeDir = join(root, 'fake');
  mkdirSync(join(root, 'bin'));
  mkdirSync(fakeDir);
  writeFileSync(join(root, 'bin', 'gh'), FAKE_GH);
  chmodSync(join(root, 'bin', 'gh'), 0o755);
  previousPath = process.env.PATH;
  previousOmcHome = process.env.OMC_HOME;
  previousOmcEventWatch = process.env.OMC_EVENT_WATCH;
  process.env.PATH = `${join(root, 'bin')}${delimiter}${previousPath ?? ''}`;
  process.env.FAKE_GH_DIR = fakeDir;
  process.env.OMC_HOME = join(root, 'omc-home');
  writeGh([{ number: 7, state: 'OPEN', title: 'Add thing', updatedAt: '2026-12-18T10:00:00Z' }], []);
});

afterEach(() => {
  process.env.PATH = previousPath;
  if (previousOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = previousOmcHome;
  if (previousOmcEventWatch === undefined) delete process.env.OMC_EVENT_WATCH;
  else process.env.OMC_EVENT_WATCH = previousOmcEventWatch;
  delete process.env.FAKE_GH_DIR;
  rmSync(root, { recursive: true, force: true });
});

describe('event-watch GitHub polling', () => {
  it('reports one github-pr when an open pull request is merged, and nothing for the first poll', async () => {
    const state = createGithubState();
    const { events, emit } = collector();
    await observeGithub('x/y', state, emit);
    expect(events).toEqual([]);

    writeGh([{ number: 7, state: 'MERGED', title: 'Add thing', updatedAt: '2026-12-18T11:00:00Z' }], []);
    await observeGithub('x/y', state, emit);
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe('github-pr');
    expect(events[0].eventId).toBe('gh:x/y:pr:7:MERGED');
    expect(events[0].detail).toContain('MERGED');
  });

  it('reports a workflow run when its conclusion appears', async () => {
    writeGh([], [{ databaseId: 9, status: 'in_progress', conclusion: '', startedAt: '2026-12-22T10:00:00Z' }]);
    const state = createGithubState();
    const { events, emit } = collector();
    await observeGithub('x/y', state, emit);
    writeGh([], [{ databaseId: 9, status: 'completed', conclusion: 'success', startedAt: '2026-12-22T10:00:00Z' }]);
    await observeGithub('x/y', state, emit);
    expect(events.map((event) => event.event)).toEqual(['github-run']);
    expect(events[0].eventId).toBe('gh:x/y:run:9:started:2026-12-22T10:00:00Z:success');
  });

  it('fails fatally when gh is not logged in on the first poll', async () => {
    writeFileSync(join(fakeDir, 'fail'), '');
    const state = createGithubState();
    const { emit } = collector();
    await expect(observeGithub('x/y', state, emit)).rejects.toBeInstanceOf(FatalWatchError);
  });

  it('reports a pull request change again on the next poll when nothing delivered it', async () => {
    const state = createGithubState();
    const ids: string[] = [];
    let outcome: 'sent' | 'undelivered' = 'undelivered';
    const emit = async (event: WatchEvent): Promise<'sent' | 'undelivered'> => {
      ids.push(event.eventId);
      return outcome;
    };
    await observeGithub('x/y', state, emit);
    writeGh([{ number: 7, state: 'MERGED', title: 'Add thing', updatedAt: '2026-12-18T11:00:00Z' }], []);
    await observeGithub('x/y', state, emit);
    outcome = 'sent';
    await observeGithub('x/y', state, emit);
    await observeGithub('x/y', state, emit);
    expect(ids).toEqual(['gh:x/y:pr:7:MERGED', 'gh:x/y:pr:7:MERGED']);
  });

  it('reports a pull request created 30 seconds before the previous poll once, when it first shows in the next poll', async () => {
    writeGh([], []);
    const state = createGithubState();
    const { events, emit } = collector();
    await observeGithub('x/y', state, emit);
    const createdAt = new Date(state.readAtMs - 30_000).toISOString();
    writeGh([{ number: 8, state: 'OPEN', title: 'Listed late', createdAt, updatedAt: createdAt }], []);
    await observeGithub('x/y', state, emit);
    await observeGithub('x/y', state, emit);
    expect(events.map((event) => event.eventId)).toEqual(['gh:x/y:pr:8:OPEN']);
  });

  it('does not report that pull request again when it leaves the list and comes back within the slack', async () => {
    writeGh([], []);
    const state = createGithubState();
    const { events, emit } = collector();
    await observeGithub('x/y', state, emit);
    const createdAt = new Date(state.readAtMs - 30_000).toISOString();
    const pr = { number: 8, state: 'OPEN', title: 'Listed late', createdAt, updatedAt: createdAt };
    writeGh([pr], []);
    await observeGithub('x/y', state, emit);
    writeGh([], []);
    await observeGithub('x/y', state, emit);
    writeGh([pr], []);
    await observeGithub('x/y', state, emit);
    expect(events.map((event) => event.eventId)).toEqual(['gh:x/y:pr:8:OPEN']);
  });

  it('does not report an old pull request that enters the window, even within the slack', async () => {
    writeGh([], []);
    const state = createGithubState();
    const { events, emit } = collector();
    await observeGithub('x/y', state, emit);
    const createdAt = new Date(Date.now() - 2 * 24 * 3_600_000).toISOString();
    writeGh([{ number: 9, state: 'OPEN', title: 'Old', createdAt, updatedAt: new Date().toISOString() }], []);
    await observeGithub('x/y', state, emit);
    expect(events).toEqual([]);
  });

  it('makes omc event-watch --gh exit with code 1 and say so when gh is not logged in', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    writeFileSync(join(fakeDir, 'fail'), '');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const code = await runEventWatch(undefined, {
      git: [],
      interval: '15',
      staleMin: '10',
      gh: 'x/y',
      ghStatus: false,
      foreground: true,
    });
    const printed = errors.mock.calls.map((args) => args.join(' ')).join('\n');
    errors.mockRestore();
    expect(code).toBe(1);
    expect(printed).toContain('gh is not logged in');
  });

  it('passes the gh check when gh is logged in, and stops at the next missing requirement', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const code = await runEventWatch(undefined, {
      git: [],
      interval: '15',
      staleMin: '10',
      gh: 'x/y',
      ghStatus: false,
      foreground: true,
    });
    const printed = errors.mock.calls.map((args) => args.join(' ')).join('\n');
    errors.mockRestore();
    expect(code).toBe(1);
    expect(printed).not.toContain('gh is not');
    expect(printed).toContain('notifications are not enabled');
  });
});

describe('event-watch GitHub webhook mapping', () => {
  it('maps a merged pull_request webhook to the same event id as polling', () => {
    const event = githubWebhookEvent('pull_request', {
      action: 'closed',
      repository: { full_name: 'x/y' },
      pull_request: { number: 7, state: 'closed', merged: true, title: 'Add thing' },
    });
    expect(event?.event).toBe('github-pr');
    expect(event?.eventId).toBe('gh:x/y:pr:7:MERGED');
  });

  it('maps a completed workflow_run webhook to a github-run event', () => {
    const event = githubWebhookEvent('workflow_run', {
      repository: { full_name: 'x/y' },
      workflow_run: { id: 9, status: 'completed', conclusion: 'success', run_started_at: '2026-12-22T10:00:00Z' },
    });
    expect(event?.event).toBe('github-run');
    expect(event?.eventId).toBe('gh:x/y:run:9:started:2026-12-22T10:00:00Z:success');
  });

  it('returns null for other webhook kinds', () => {
    expect(githubWebhookEvent('issues', { repository: { full_name: 'x/y' } })).toBeNull();
  });
});
