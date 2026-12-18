import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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
    await client.waitFor('id: 0\nevent: snapshot\n');
    stopSession(cwd, 'Rendered the board');
    await client.waitFor('id: 1\nevent: change\n', 3000);
    client.close();
  });

  it('replays events after Last-Event-ID inside the buffer and sends a snapshot outside it', async () => {
    const cwd = makeWorkspace();
    startSession(cwd);
    const board = await startBoard(cwd, { pollIntervalMs: 20 });

    const first = await openSse(`${board.url}events`);
    await first.waitFor('id: 0\nevent: snapshot\n');
    stopSession(cwd, 'Rendered the board');
    await first.waitFor('id: 1\nevent: change\n');
    first.close();

    const replay = await openSse(`${board.url}events`, { 'Last-Event-ID': '0' });
    await replay.waitFor('id: 1\nevent: change\n');
    expect(replay.text()).not.toContain('event: snapshot');
    replay.close();

    const stale = await openSse(`${board.url}events`, { 'Last-Event-ID': '9999' });
    await stale.waitFor('event: snapshot\n');
    expect(stale.text()).not.toContain('event: change');
    stale.close();
  });

  it('answers non-GET methods with 405', async () => {
    const cwd = makeWorkspace();
    startSession(cwd);
    const board = await startBoard(cwd);

    const response = await fetch(`${board.url}snapshot`, { method: 'POST' });
    expect(response.status).toBe(405);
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

  it('redacts tokens in timeline texts', async () => {
    const cwd = makeWorkspace();
    startSession(cwd);
    stopSession(cwd, 'finished with xoxb-123456789012-abcDEF');
    const board = await startBoard(cwd);

    const body = (await (await fetch(`${board.url}snapshot`)).json()) as MissionBoardState;
    const details = body.missions.flatMap((mission) => mission.timeline.map((event) => event.detail));
    expect(details.join('\n')).not.toContain('123456789012-abcDEF');
    expect(details.join('\n')).toContain('xoxb-****');
  });

  it('refuses a non-loopback host without a token, and an empty token', async () => {
    const cwd = makeWorkspace();
    await expect(startMissionBoardServer(cwd, { host: '0.0.0.0', port: 0 })).rejects.toThrow(/token/);
    await expect(startMissionBoardServer(cwd, { host: '127.0.0.1', port: 0, token: '' })).rejects.toThrow(/token/);
  });
});
