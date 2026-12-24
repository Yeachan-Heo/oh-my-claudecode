import { describe, expect, it } from 'vitest';
import { buildReport } from '../aggregate.js';
import type { DiscordMessage } from '../collect-discord.js';
import { reportWindow, type GithubEvent } from '../collect-github.js';
import { renderTeamReport } from '../template.js';

/**
 * Own thresholds (not from the source project): aggregation and rendering of a
 * fixture of 2000 issues, 1000 commits and 1500 Discord messages must take under
 * 2 s and grow the heap by under 100 MB. No network: the fixture is in memory.
 */
const MAX_MS = 2000;
const MAX_HEAP_GROWTH_BYTES = 100 * 1024 * 1024;

const START = Date.parse('2026-12-18T00:00:00.000Z');
const WINDOW = reportWindow('week', new Date('2026-12-19T00:00:00.000Z'));
const PEOPLE = Array.from({ length: 60 }, (_, i) => `person-${i}`);
const REPOS = Array.from({ length: 25 }, (_, i) => `acme/repo-${i}`);

function fixture(): { github: GithubEvent[]; messages: DiscordMessage[] } {
  const github: GithubEvent[] = [];
  for (let i = 0; i < 1000; i++) {
    github.push({
      source: 'github',
      kind: 'commit',
      repo: REPOS[i % REPOS.length],
      person: PEOPLE[i % PEOPLE.length],
      at: new Date(START + i * 60_000).toISOString(),
    });
  }
  for (let i = 0; i < 2000; i++) {
    github.push({
      source: 'github',
      kind: 'issue',
      repo: REPOS[i % REPOS.length],
      person: PEOPLE[(i * 7) % PEOPLE.length],
      at: new Date(START + i * 45_000).toISOString(),
    });
  }
  const messages: DiscordMessage[] = Array.from({ length: 1500 }, (_, i) => ({
    person: PEOPLE[(i * 3) % PEOPLE.length],
    at: new Date(START + i * 30_000).toISOString(),
  }));
  return { github, messages };
}

describe('team report performance', () => {
  it('aggregates and renders 2000 issues, 1000 commits and 1500 messages within the own budget', () => {
    const { github, messages } = fixture();

    const heapBefore = process.memoryUsage().heapUsed;
    const started = performance.now();
    const data = buildReport({
      window: WINDOW,
      generatedAt: WINDOW.end,
      github,
      discord: { channelId: '123456789012345678', includeText: false, messages },
      warnings: [],
    });
    const markdown = renderTeamReport(1, data);
    const elapsedMs = performance.now() - started;
    const heapGrowth = process.memoryUsage().heapUsed - heapBefore;

    expect(data.totals).toEqual({ commits: 1000, prs: 0, issues: 2000, messages: 1500 });
    expect(data.people).toHaveLength(PEOPLE.length);
    expect(markdown).toContain('## People');
    expect(elapsedMs, `aggregation and rendering took ${elapsedMs.toFixed(0)} ms`).toBeLessThan(MAX_MS);
    expect(heapGrowth, `heap grew by ${(heapGrowth / 1024 / 1024).toFixed(1)} MB`).toBeLessThan(MAX_HEAP_GROWTH_BYTES);
  });
});
