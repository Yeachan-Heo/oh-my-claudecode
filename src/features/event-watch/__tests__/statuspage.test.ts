import { describe, expect, it } from 'vitest';
import type { WatchEvent } from '../types.js';
import { createStatusState, observeGithubStatus } from '../statuspage.js';

function statusResponse(status: string, updatedAt: string): Response {
  const body = {
    components: [
      { name: 'API Requests', status: 'operational', updated_at: updatedAt },
      { name: 'Actions', status, updated_at: updatedAt },
    ],
  };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('event-watch GitHub status observer', () => {
  it('reports one github-status when the Actions component leaves operational', async () => {
    let current = statusResponse('operational', '2026-12-18T10:00:00Z');
    const fetchFn = (async () => current.clone()) as unknown as typeof fetch;
    const state = createStatusState();
    const events: WatchEvent[] = [];
    const emit = async (event: WatchEvent): Promise<unknown> => {
      events.push(event);
      return true;
    };

    await observeGithubStatus(state, emit, fetchFn);
    expect(events).toEqual([]);

    current = statusResponse('major_outage', '2026-12-18T10:05:00Z');
    await observeGithubStatus(state, emit, fetchFn);
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe('github-status');
    expect(events[0].detail).toContain('major_outage');
  });

  it('rejects when the status endpoint answers with an error', async () => {
    const fetchFn = (async () => new Response('nope', { status: 503 })) as unknown as typeof fetch;
    await expect(observeGithubStatus(createStatusState(), async () => true, fetchFn)).rejects.toThrow(/503/);
  });
});
