import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { GhRunner } from '../../../factory/map-ingest.js';
import { fakeFleetGraphql, SETTINGS, type FakePrForGraphql } from './test-helpers.js';
import { FLEET_NEEDS_HUMAN_LABEL, FLEET_TAKEOVER_LABEL, listFleetPrs, resolveFleetRepo, type FleetContext } from '../index.js';

describe('PR fleet list', () => {
  let root: string;
  let stateDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pr-fleet-list-'));
    stateDir = join(root, 'state');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function ctxWith(gh: GhRunner): FleetContext {
    return { stateDir, gh, settings: SETTINGS, now: Date.now(), enabled: true };
  }

  function writeRegistry(prs: Record<string, { lastVerdict: string }>): void {
    mkdirSync(stateDir, { recursive: true });
    const entries = Object.fromEntries(
      Object.entries(prs).map(([key, value]) => [
        key,
        {
          repo: 'o/r',
          pr: Number(key.split('#')[1]),
          rounds: 2,
          lastRound: 2,
          consecutiveFailures: 0,
          takeover: true,
          armedAt: new Date(0).toISOString(),
          needsHumanAt: null,
          releasedAt: null,
          ...value,
        },
      ]),
    );
    writeFileSync(join(stateDir, 'pr-fleet.json'), JSON.stringify({ version: 1, prs: entries }));
  }

  const pr = (number: number, extra: Record<string, unknown> = {}) => ({
    number,
    title: `PR ${number}`,
    labels: [{ name: FLEET_TAKEOVER_LABEL }],
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    statusCheckRollup: [{ conclusion: 'SUCCESS', state: '' }],
    ...extra,
  });

  function listRunner(prs: FakePrForGraphql[], seen: string[][] = []): GhRunner {
    const graphql = fakeFleetGraphql(prs);
    return (args) => {
      seen.push(args);
      if (args[0] === 'api' && args[1] === 'graphql') return graphql(args);
      if (args[0] === 'repo' && args[1] === 'view') return { status: 0, stdout: JSON.stringify({ nameWithOwner: 'o/r' }), stderr: '' };
      return { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` };
    };
  }

  it('gives one row per PR under takeover with its state', () => {
    writeRegistry({ 'o/r#1': { lastVerdict: 'progress' }, 'o/r#2': { lastVerdict: 'progress' }, 'o/r#3': { lastVerdict: 'progress' }, 'o/r#4': { lastVerdict: 'progress' } });
    const rows = listFleetPrs(ctxWith(listRunner([
      pr(1),
      pr(2, { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }),
      pr(3, { statusCheckRollup: [{ conclusion: 'FAILURE', state: '' }] }),
      pr(4, { labels: [{ name: FLEET_TAKEOVER_LABEL }, { name: FLEET_NEEDS_HUMAN_LABEL }] }),
    ])), 'o/r');
    expect(rows.map((r) => [r.pr, r.state])).toEqual([
      [1, 'working'],
      [2, 'conflicting'],
      [3, 'ci-red'],
      [4, 'needs-human'],
    ]);
    expect(rows[0]).toMatchObject({ repo: 'o/r', title: 'PR 1' });
  });

  it('marks a PR idle when babysit has no record of it or its last round waited', () => {
    writeRegistry({ 'o/r#6': { lastVerdict: 'waiting' } });
    const rows = listFleetPrs(ctxWith(listRunner([pr(5), pr(6)])), 'o/r');
    expect(rows.map((r) => [r.pr, r.state])).toEqual([
      [5, 'idle'],
      [6, 'idle'],
    ]);
  });

  it('reads the current repository when --repo is not given', () => {
    const seen: string[][] = [];
    expect(resolveFleetRepo(ctxWith(listRunner([], seen)))).toBe('o/r');
    expect(resolveFleetRepo(ctxWith(listRunner([], seen)), 'x/y')).toBe('x/y');
    expect(seen).toHaveLength(1);
  });

  it('paginates past 200 PRs under takeover', () => {
    const prs = Array.from({ length: 205 }, (_, index) => pr(index + 1));
    const seen: string[][] = [];
    const rows = listFleetPrs(ctxWith(listRunner(prs, seen)), 'o/r');
    expect(rows.map((row) => row.pr)).toEqual(prs.map((item) => item.number));
    expect(seen.filter((args) => args[0] === 'api' && args[1] === 'graphql')).toHaveLength(3);
  });

  it('fails listing on GraphQL errors instead of returning a partial fleet', () => {
    const runner: GhRunner = (args) => (args[0] === 'api' && args[1] === 'graphql'
      ? { status: 0, stderr: '', stdout: JSON.stringify({ errors: [{ message: 'rate limited' }] }) }
      : { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` });
    expect(() => listFleetPrs(ctxWith(runner), 'o/r')).toThrow(/rate limited/);
  });

  it('fails listing when the GraphQL connection is missing', () => {
    const runner: GhRunner = (args) => (args[0] === 'api' && args[1] === 'graphql'
      ? { status: 0, stderr: '', stdout: JSON.stringify({ data: {} }) }
      : { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` });
    expect(() => listFleetPrs(ctxWith(runner), 'o/r')).toThrow(/cannot parse gh output for pr list o\/r/);
  });

  it('rejects missing or repeated pagination cursors', () => {
    const missing: GhRunner = (args) => (args[0] === 'api' && args[1] === 'graphql'
      ? { status: 0, stderr: '', stdout: JSON.stringify({ data: { repository: { pullRequests: {
        pageInfo: { hasNextPage: true, endCursor: null }, nodes: [],
      } } } }) }
      : { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` });
    expect(() => listFleetPrs(ctxWith(missing), 'o/r')).toThrow(/pagination made no progress/);

    const repeated: GhRunner = (args) => (args[0] === 'api' && args[1] === 'graphql'
      ? { status: 0, stderr: '', stdout: JSON.stringify({ data: { repository: { pullRequests: {
        pageInfo: { hasNextPage: true, endCursor: 'same' }, nodes: [],
      } } } }) }
      : { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` });
    expect(() => listFleetPrs(ctxWith(repeated), 'o/r')).toThrow(/pagination made no progress/);
  });

  it('classifies a failing check past the first 100 contexts from the rollup state', () => {
    writeRegistry({ 'o/r#9': { lastVerdict: 'progress' } });
    const contexts = Array.from({ length: 101 }, (_, index) => ({ conclusion: index === 100 ? 'FAILURE' : 'SUCCESS', state: '' }));
    const rows = listFleetPrs(ctxWith(listRunner([
      pr(9, { statusCheckRollup: contexts, statusCheckRollupState: 'FAILURE' }),
    ])), 'o/r');

    expect(rows.map((row) => [row.pr, row.state])).toEqual([[9, 'ci-red']]);
  });
});
