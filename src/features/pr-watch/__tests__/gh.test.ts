import { describe, expect, it } from 'vitest';
import { fetchPrFacts, parseChecksResult, parsePrUrl, resolvePrRef, type GhRunner } from '../gh.js';

const URL_12 = 'https://github.com/acme/app/pull/12';

function fakeGh(responses: Record<string, { code: number; stdout?: string; stderr?: string }>): GhRunner & { calls: string[] } {
  const calls: string[] = [];
  const run = (async (args: string[]) => {
    const joined = args.join(' ');
    calls.push(joined);
    const key = Object.keys(responses).find((prefix) => joined.startsWith(prefix));
    if (key === undefined) throw new Error(`unexpected gh call: ${joined}`);
    const hit = responses[key];
    return { code: hit.code, stdout: hit.stdout ?? '', stderr: hit.stderr ?? '' };
  }) as GhRunner & { calls: string[] };
  run.calls = calls;
  return run;
}

describe('parseChecksResult', () => {
  it('reads the bucket list when checks ran, with or without failures (exit 0 and 8)', () => {
    const json = JSON.stringify([{ name: 'build', bucket: 'fail' }]);
    expect(parseChecksResult(0, json, '')).toEqual([{ name: 'build', bucket: 'fail' }]);
    expect(parseChecksResult(8, json, '')).toEqual([{ name: 'build', bucket: 'fail' }]);
  });

  it('treats exit 1 with "no checks reported" as an empty list, not as a failure', () => {
    expect(parseChecksResult(1, '', 'no checks reported on the "main" branch')).toEqual([]);
  });

  it('throws on any other non-zero exit', () => {
    expect(() => parseChecksResult(1, '', 'HTTP 502')).toThrow(/HTTP 502/);
  });
});

describe('PR references', () => {
  it('parses owner, repo and number from a pull request URL', () => {
    expect(parsePrUrl(URL_12)).toEqual({ url: URL_12, host: 'github.com', owner: 'acme', repo: 'app', number: 12 });
    expect(parsePrUrl('https://github.com/acme/app/issues/12')).toBeUndefined();
  });

  it('keeps the host of a GitHub Enterprise pull request URL', () => {
    const url = 'https://ghe.example.com/Acme/App/pull/7';
    expect(parsePrUrl(url)).toEqual({ url, host: 'ghe.example.com', owner: 'Acme', repo: 'App', number: 7 });
  });

  it('resolves a bare number through gh pr view in the given directory', async () => {
    const gh = fakeGh({ 'pr view 12 --json url': { code: 0, stdout: JSON.stringify({ url: URL_12 }) } });
    await expect(resolvePrRef('12', gh, '/tmp/x')).resolves.toEqual({ url: URL_12, host: 'github.com', owner: 'acme', repo: 'app', number: 12 });
    expect(gh.calls).toEqual(['pr view 12 --json url']);
  });
});

describe('fetchPrFacts', () => {
  it('combines the pr view fields with the check buckets', async () => {
    const gh = fakeGh({
      'pr view': {
        code: 0,
        stdout: JSON.stringify({
          state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'UNSTABLE',
          reviewDecision: '', headRefOid: 'abc123',
        }),
      },
      'pr checks': { code: 0, stdout: JSON.stringify([{ name: 'build', bucket: 'fail' }]) },
    });
    const facts = await fetchPrFacts(URL_12, gh, '/tmp/x');
    expect(gh.calls[0]).toBe(`pr view ${URL_12} --json state,isDraft,mergeable,mergeStateStatus,reviewDecision,headRefOid`);
    expect(gh.calls[1]).toBe(`pr checks ${URL_12} --json name,bucket`);
    expect(facts).toMatchObject({ state: 'OPEN', headRefOid: 'abc123', checks: [{ name: 'build', bucket: 'fail' }] });
  });
});
