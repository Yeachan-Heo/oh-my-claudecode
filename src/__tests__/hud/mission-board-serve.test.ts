import { request as httpRequest } from 'node:http';
import vm from 'node:vm';
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import {
  type MissionBoardState,
  mergeMissionBoardStates,
  recordMissionAgentStart,
  recordMissionAgentStop,
  refreshMissionBoardState,
} from '../../hud/mission-board.js';
import {
  MISSION_BOARD_SNAPSHOT_CONFIG,
  type MissionBoardServer,
  type MissionBoardServeOptions,
  startMissionBoardServer,
} from '../../hud/mission-board-serve.js';

const SESSION = 'sess-board';
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const tempDirs: string[] = [];
const servers: MissionBoardServer[] = [];

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-mission-serve-'));
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  tempDirs.push(dir);
  mkdirSync(join(dir, '.omc', 'state'), { recursive: true });
  return dir;
}

function startSession(cwd: string, taskDescription = 'Serve the board'): void {
  recordMissionAgentStart(cwd, {
    sessionId: SESSION,
    agentId: 'agent-1',
    agentType: 'oh-my-claudecode:executor',
    parentMode: 'ultrawork',
    taskDescription,
  }, SESSION);
}

function stopSession(cwd: string, outputSummary: string): void {
  recordMissionAgentStop(cwd, {
    sessionId: SESSION,
    agentId: 'agent-1',
    success: true,
    outputSummary,
  }, SESSION);
}

async function startBoard(
  cwd: string,
  options: Partial<MissionBoardServeOptions> = {},
): Promise<MissionBoardServer> {
  const board = await startMissionBoardServer(cwd, { host: '127.0.0.1', port: 0, ...options });
  servers.push(board);
  return board;
}

interface SseClient {
  text(): string;
  waitFor(needle: string, timeoutMs?: number): Promise<string>;
  close(): void;
}

// Reads a text/event-stream response in the background; waitFor polls the collected text.
async function openSse(url: string, headers: Record<string, string> = {}): Promise<SseClient> {
  const controller = new AbortController();
  const response = await fetch(url, { headers, signal: controller.signal });
  if (!response.body) throw new Error(`no body for ${url}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let collected = '';
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        collected += decoder.decode(value, { stream: true });
      }
    } catch {
      // Aborted by close().
    }
  })();
  return {
    text: () => collected,
    async waitFor(needle: string, timeoutMs = 3000): Promise<string> {
      const deadline = Date.now() + timeoutMs;
      while (!collected.includes(needle)) {
        if (Date.now() > deadline) {
          throw new Error(`no ${JSON.stringify(needle)} within ${timeoutMs} ms; got ${JSON.stringify(collected)}`);
        }
        await new Promise((resolve) => { setTimeout(resolve, 20); });
      }
      return collected;
    },
    close: () => controller.abort(),
  };
}

// GET with an explicit Host header, which fetch does not let a test set.
function getWithHost(port: string, host: string, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, headers: { Host: host } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
});

describe('mission board live server', () => {
  it('serves /snapshot as the merged mission state', async () => {
    const cwd = makeWorkspace();
    startSession(cwd);
    const board = await startBoard(cwd);

    const response = await fetch(`${board.url}snapshot`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as MissionBoardState;

    const expected = mergeMissionBoardStates(
      [refreshMissionBoardState(cwd, MISSION_BOARD_SNAPSHOT_CONFIG, SESSION)],
      MISSION_BOARD_SNAPSHOT_CONFIG,
    );
    expect(body.missions).toEqual(expected.missions);
    expect(body.missions.map((mission) => mission.id)).toEqual([`session:${SESSION}:ultrawork`]);
  });

  it('pushes a change event within 3 seconds of a stop and a snapshot on connect', async () => {
    const cwd = makeWorkspace();
    startSession(cwd);
    const board = await startBoard(cwd);

    const client = await openSse(`${board.url}events`);
    await client.waitFor('event: snapshot\n');
    const firstId = eventIdsIn(client.text(), 'snapshot')[0];
    expect(firstId).toMatch(/^[0-9a-f]+:0$/);
    stopSession(cwd, 'Rendered the board');
    await client.waitFor('event: change\n', 3000);
    const changeId = eventIdsIn(client.text(), 'change')[0];
    expect(changeId).toBe(`${firstId!.split(':')[0]}:1`);
    client.close();
  });

  it('replays events after Last-Event-ID inside the buffer and sends a snapshot outside it', async () => {
    const cwd = makeWorkspace();
    startSession(cwd);
    const board = await startBoard(cwd, { pollIntervalMs: 20 });

    const first = await openSse(`${board.url}events`);
    await first.waitFor('event: snapshot\n');
    const snapshotId = eventIdsIn(first.text(), 'snapshot')[0]!;
    const epoch = snapshotId.split(':')[0];
    stopSession(cwd, 'Rendered the board');
    await first.waitFor('event: change\n');
    const changeId = eventIdsIn(first.text(), 'change')[0];
    expect(changeId).toBe(`${epoch}:1`);
    first.close();

    const replay = await openSse(`${board.url}events`, { 'Last-Event-ID': snapshotId });
    await replay.waitFor('event: change\n');
    expect(replay.text()).toContain(`id: ${changeId}\nevent: change\n`);
    expect(replay.text()).not.toContain('event: snapshot');
    replay.close();

    const stale = await openSse(`${board.url}events`, { 'Last-Event-ID': `${epoch}:9999` });
    await stale.waitFor('event: snapshot\n');
    expect(stale.text()).not.toContain('event: change');
    stale.close();
  });

  it('forces a fresh snapshot when the Last-Event-ID or page id comes from an earlier server process', async () => {
    const cwd = makeWorkspace();
    startSession(cwd, 'Before restart');
    const first = await startMissionBoardServer(cwd, { host: '127.0.0.1', port: 0, pollIntervalMs: 20 });
    const oldPage = await (await fetch(first.url)).text();
    const oldPageId = pageIdOf(oldPage);
    const firstClient = await openSse(`${first.url}events`);
    await firstClient.waitFor('event: snapshot\n');
    const oldId = eventIdsIn(firstClient.text(), 'snapshot')[0]!;
    expect(oldId).toBe(oldPageId);
    firstClient.close();
    await first.close();

    stopSession(cwd, 'After restart');
    const second = await startBoard(cwd, { pollIntervalMs: 20 });
    const client = await openSse(`${second.url}events`, { 'Last-Event-ID': oldId });
    await client.waitFor('event: snapshot\n');
    const newId = eventIdsIn(client.text(), 'snapshot')[0]!;
    expect(newId).not.toBe(oldId);
    expect(client.text()).toContain('After restart');
    client.close();
    expect(runPageScript(oldPage, [{ type: 'snapshot', lastEventId: newId }])).toBe(1);
  });

  it('answers non-GET methods with 405', async () => {
    const cwd = makeWorkspace();
    startSession(cwd);
    const board = await startBoard(cwd);

    const response = await fetch(`${board.url}snapshot`, { method: 'POST' });
    expect(response.status).toBe(405);
  });

  it('restricts the live snapshot and polls to the selected session', async () => {
    const cwd = makeWorkspace();
    startSession(cwd, 'Selected session');
    recordMissionAgentStart(cwd, {
      sessionId: 'other-session',
      agentId: 'agent-2',
      agentType: 'oh-my-claudecode:executor',
      parentMode: 'ultrawork',
      taskDescription: 'Other session',
    }, 'other-session');
    const board = await startBoard(cwd, { session: SESSION, pollIntervalMs: 20 });

    const selected = (await (await fetch(`${board.url}snapshot`)).json()) as MissionBoardState;
    expect(selected.missions.map((mission) => mission.id)).toEqual([`session:${SESSION}:ultrawork`]);

    const client = await openSse(`${board.url}events`);
    await client.waitFor('event: snapshot\n');
    recordMissionAgentStop(cwd, {
      sessionId: 'other-session',
      agentId: 'agent-2',
      success: true,
      outputSummary: 'Other finished',
    }, 'other-session');
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    expect(client.text()).not.toContain('event: change');
    client.close();
  });

  it('requires the token when one is set, as a bearer header or a token query parameter', async () => {
    const cwd = makeWorkspace();
    startSession(cwd);
    const board = await startBoard(cwd, { token: 'board-secret' });

    expect((await fetch(`${board.url}snapshot`)).status).toBe(401);
    expect((await fetch(`${board.url}snapshot`, { headers: { Authorization: 'Bearer wrong' } })).status).toBe(401);
    expect((await fetch(`${board.url}snapshot`, { headers: { Authorization: 'Bearer board-secret' } })).status).toBe(200);
    expect((await fetch(`${board.url}snapshot?token=board-secret`)).status).toBe(200);
  });

  it('serves the HTML page with escaped mission text and without the token', async () => {
    const cwd = makeWorkspace();
    startSession(cwd, '<img src=x onerror=alert(1)>');
    const board = await startBoard(cwd, { token: 'board-secret' });

    const response = await fetch(`${board.url}?token=board-secret`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    const html = await response.text();
    expect(html).toContain('&lt;img src=x');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('EventSource');
    expect(html).not.toContain('board-secret');
  });

  it('redacts tokens in every free-text field, on /snapshot, in the SSE snapshot and in the HTML', async () => {
    const cwd = makeWorkspace();
    startSession(cwd, 'Deploy with xoxb-123456789012-abcDEF');
    stopSession(cwd, 'finished with xoxb-987654321098-zyxWVU');
    const board = await startBoard(cwd, { token: 'board-secret' });
    const auth = { Authorization: 'Bearer board-secret' };

    const snapshot = await (await fetch(`${board.url}snapshot`, { headers: auth })).text();
    const events = await openSse(`${board.url}events`, auth);
    await events.waitFor('event: snapshot\n');
    const page = await (await fetch(`${board.url}?token=board-secret`)).text();

    const agent = (JSON.parse(snapshot) as MissionBoardState).missions[0]!.agents[0]!;
    expect(agent.latestUpdate).toBe('finished with xoxb-****');
    expect(agent.completedSummary).toBe('finished with xoxb-****');
    for (const body of [snapshot, events.text(), page]) {
      expect(body).not.toContain('123456789012-abcDEF');
      expect(body).not.toContain('987654321098-zyxWVU');
    }
    events.close();
  });

  it('does not write the persisted mission state while it polls', async () => {
    const cwd = makeWorkspace();
    startSession(cwd);
    const file = join(getOmcRoot(cwd), 'state', 'sessions', SESSION, 'mission-state.json');
    const past = new Date('2020-01-01T00:00:00Z');
    utimesSync(file, past, past);
    await startBoard(cwd, { pollIntervalMs: 20 });

    await new Promise((resolve) => { setTimeout(resolve, 200); });
    expect(statSync(file).mtimeMs).toBe(past.getTime());
  });

  it('refuses a Host header that is not loopback when no token is set (DNS rebinding)', async () => {
    const cwd = makeWorkspace();
    startSession(cwd);
    const board = await startBoard(cwd);
    const port = new URL(board.url).port;

    expect(await getWithHost(port, `127.0.0.1:${port}`, '/snapshot')).toBe(200);
    expect(await getWithHost(port, `rebind.example:${port}`, '/snapshot')).toBe(403);
  });

  it('refuses a non-loopback host without a token, and an empty token', async () => {
    const cwd = makeWorkspace();
    await expect(startMissionBoardServer(cwd, { host: '0.0.0.0', port: 0 })).rejects.toThrow(/token/);
    await expect(startMissionBoardServer(cwd, { host: '127.0.0.1', port: 0, token: '' })).rejects.toThrow(/token/);
  });
});

/**
 * Runs the script of the page in a fake browser: EventSource is a stub, and the events are fired by the test.
 * Returns how many times the page asked to reload.
 */
function runPageScript(html: string, events: Array<{ type: string; lastEventId: string }>): number {
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';
  const listeners = new Map<string, Array<(event: { lastEventId: string }) => void>>();
  let reloads = 0;
  class FakeEventSource {
    addEventListener(type: string, listener: (event: { lastEventId: string }) => void): void {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    }
  }
  vm.runInNewContext(script, {
    EventSource: FakeEventSource,
    location: { search: '', reload: () => { reloads += 1; } },
  });
  for (const event of events) {
    for (const listener of listeners.get(event.type) ?? []) listener({ lastEventId: event.lastEventId });
  }
  return reloads;
}

function pageIdOf(html: string): string {
  const match = /var pageId = ("(?:[^"\\]|\\.)*");/.exec(html);
  if (!match) throw new Error('no pageId in page');
  return JSON.parse(match[1]!) as string;
}

function eventIdsIn(text: string, event: 'snapshot' | 'change'): string[] {
  const pattern = new RegExp(`id: ([^\\n]+)\\nevent: ${event}\\n`, 'g');
  const ids: string[] = [];
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) ids.push(match[1]!);
  return ids;
}

/** GET with a raw request target, which the URL parser may refuse. */
function getTarget(port: string, target: string): Promise<number> {
  return getWithHost(port, `127.0.0.1:${port}`, target);
}

describe('mission board live server: request targets and the page reload', () => {
  it('answers a request target the URL parser refuses with 400, and keeps serving', async () => {
    const cwd = makeWorkspace();
    startSession(cwd);
    const board = await startBoard(cwd);
    const port = new URL(board.url).port;

    for (const target of ['//', '//a%zz', '//[']) {
      expect(await getTarget(port, target), target).toBe(400);
    }
    expect((await fetch(`${board.url}snapshot`)).status).toBe(200);
  });

  it('embeds the id of its state in the page, and reloads when the stream reports a newer state', async () => {
    const cwd = makeWorkspace();
    startSession(cwd);
    const board = await startBoard(cwd, { pollIntervalMs: 20 });

    const page = await (await fetch(board.url)).text();
    const pageId = pageIdOf(page);
    expect(pageId).toMatch(/^[0-9a-f]+:0$/);
    expect(runPageScript(page, [{ type: 'snapshot', lastEventId: pageId }])).toBe(0);

    // A mission changes after the page was rendered and before the stream connects: the first snapshot carries the change.
    stopSession(cwd, 'Rendered the board');
    await new Promise((resolve) => { setTimeout(resolve, 150); });
    const events = await openSse(`${board.url}events`);
    await events.waitFor('event: snapshot\n');
    const snapshotId = eventIdsIn(events.text(), 'snapshot')[0]!;
    events.close();
    expect(snapshotId).toBe(`${pageId.split(':')[0]}:1`);
    expect(runPageScript(page, [{ type: 'snapshot', lastEventId: snapshotId }])).toBe(1);
    expect(runPageScript(page, [{ type: 'change', lastEventId: snapshotId }])).toBe(1);
  });
});
