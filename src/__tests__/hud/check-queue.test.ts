import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../../../scripts/lib/check-queue.mjs', () => ({
  listCheckTickets: vi.fn(),
}));

import { listCheckTickets, type CheckTicket } from '../../../scripts/lib/check-queue.mjs';
import { readCheckQueueWait, renderCheckQueue } from '../../hud/elements/check-queue.js';

const mockListCheckTickets = vi.mocked(listCheckTickets);

function ticket(id: string, sessionId: string, state: 'waiting' | 'holding' = 'waiting'): CheckTicket {
  return {
    version: 1,
    id,
    state,
    label: 'vitest',
    cwd: '/repo',
    pid_namespace: null,
    session_id: sessionId,
    agent_id: null,
    tool_use_id: null,
    owner: { pid: 1, start: null },
    holder: null,
    created_at: 0,
    granted_at: null,
  };
}

describe('check-queue HUD element', () => {
  let omcHome: string;
  const savedOmcHome = process.env.OMC_HOME;

  beforeEach(() => {
    vi.clearAllMocks();
    omcHome = mkdtempSync(join(tmpdir(), 'hud-check-queue-'));
    process.env.OMC_HOME = omcHome;
  });

  afterEach(() => {
    if (savedOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedOmcHome;
    rmSync(omcHome, { recursive: true, force: true });
  });

  function createQueueFolder(): void {
    mkdirSync(join(omcHome, 'state', 'check-queue'), { recursive: true });
  }

  it('shows the second of three waiting tickets as queue 2/3', async () => {
    createQueueFolder();
    mockListCheckTickets.mockReturnValue({
      slots: 1,
      holding: [ticket('h', 'other-session', 'holding')],
      waiting: [ticket('a', 'other-session'), ticket('b', 'sess-1'), ticket('c', 'other-session')],
    });

    const wait = await readCheckQueueWait('sess-1');

    expect(wait).toEqual({ position: 2, waiting: 3 });
    expect(renderCheckQueue(wait)).toContain('queue 2/3');
  });

  it('shows nothing when the session has no waiting ticket', async () => {
    createQueueFolder();
    mockListCheckTickets.mockReturnValue({
      slots: 1,
      holding: [ticket('h', 'sess-1', 'holding')],
      waiting: [ticket('a', 'other-session')],
    });

    const wait = await readCheckQueueWait('sess-1');

    expect(wait).toBeNull();
    expect(renderCheckQueue(wait)).toBeNull();
  });

  it('reads nothing while no queue folder exists', async () => {
    const wait = await readCheckQueueWait('sess-1');

    expect(wait).toBeNull();
    expect(renderCheckQueue(wait)).toBeNull();
    expect(mockListCheckTickets).not.toHaveBeenCalled();
  });

  it('shows nothing when the queue is busy', async () => {
    createQueueFolder();
    mockListCheckTickets.mockImplementation(() => {
      throw new Error('The check queue is busy.');
    });

    expect(await readCheckQueueWait('sess-1')).toBeNull();
  });
});
