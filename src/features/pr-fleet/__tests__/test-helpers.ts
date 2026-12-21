import { readFileSync } from 'fs';
import type { GhRunner } from '../../../factory/map-ingest.js';
import { FLEET_TAKEOVER_LABEL } from '../index.js';

export function linuxProcessStartId(pid: number): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19];
  } catch {
    return undefined;
  }
}

export interface FakeComment {
  body: string;
  createdAt: string;
}

/**
 * Stateful stand-in for `gh`: it keeps labels and comments per PR and answers
 * only the calls the fleet makes. Every call is recorded for assertions.
 */
export function fakeGh(
  clock: () => number = Date.now,
): { runner: GhRunner; calls: string[][]; labels: Map<number, Set<string>>; comments: Map<number, FakeComment[]> } {
  const calls: string[][] = [];
  const labels = new Map<number, Set<string>>();
  const comments = new Map<number, FakeComment[]>();
  const repoLabels = new Set<string>();
  const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
  const flag = (args: string[], name: string): string => args[args.indexOf(name) + 1];

  const runner: GhRunner = (args) => {
    calls.push(args);
    const [cmd, sub] = args;
    const pr = Number(args[2]);
    if (cmd === 'label' && sub === 'list') return ok(JSON.stringify([...repoLabels].map((name) => ({ name }))));
    if (cmd === 'label' && sub === 'create') {
      repoLabels.add(args[2]);
      return ok();
    }
    if (cmd === 'pr' && sub === 'edit') {
      const set = labels.get(pr) ?? new Set<string>();
      if (args.includes('--add-label')) set.add(flag(args, '--add-label'));
      if (args.includes('--remove-label')) set.delete(flag(args, '--remove-label'));
      labels.set(pr, set);
      return ok();
    }
    if (cmd === 'pr' && sub === 'comment') {
      const list = comments.get(pr) ?? [];
      list.push({ body: flag(args, '--body'), createdAt: new Date(clock()).toISOString() });
      comments.set(pr, list);
      return ok();
    }
    if (cmd === 'pr' && sub === 'view') {
      return ok(JSON.stringify({ comments: comments.get(pr) ?? [] }));
    }
    return { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` };
  };
  return { runner, calls, labels, comments };
}

export interface FakePrForGraphql {
  number: number;
  title?: string;
  labels?: Array<{ name: string }>;
  mergeable?: string;
  mergeStateStatus?: string;
  statusCheckRollup?: Array<{ conclusion?: string; state?: string }>;
  statusCheckRollupState?: string;
}

/** GraphQL stand-in for the takeover PR query: serves 100 PRs per page and follows the cursor. */
export function fakeFleetGraphql(prs: FakePrForGraphql[]): GhRunner {
  return (args) => {
    if (args[0] !== 'api' || args[1] !== 'graphql') {
      return { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` };
    }
    const afterArg = args.find((arg) => arg.startsWith('after='));
    const offset = afterArg ? Number(afterArg.slice('after='.length).replace(/^page:/, '')) : 0;
    const page = prs.slice(offset, offset + 100);
    const next = offset + page.length;
    const hasNextPage = next < prs.length;
    return {
      status: 0,
      stderr: '',
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage, endCursor: hasNextPage ? `page:${next}` : null },
              nodes: page.map((pr) => ({
                number: pr.number,
                title: pr.title ?? `PR ${pr.number}`,
                mergeable: pr.mergeable ?? 'MERGEABLE',
                mergeStateStatus: pr.mergeStateStatus ?? 'CLEAN',
                labels: { nodes: pr.labels ?? [{ name: FLEET_TAKEOVER_LABEL }] },
                commits: {
                  nodes: [{
                    commit: {
                      statusCheckRollup: {
                        state: pr.statusCheckRollupState ?? 'SUCCESS',
                        contexts: { nodes: (pr.statusCheckRollup ?? [{ conclusion: 'SUCCESS' }]).slice(0, 100) },
                      },
                    },
                  }],
                },
              })),
            },
          },
        },
      }),
    };
  };
}

export const SETTINGS = { maxRounds: 8, autoReleaseDays: 3 };
