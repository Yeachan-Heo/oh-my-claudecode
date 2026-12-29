import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkRound } from '../check.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const NONCE = 'c'.repeat(64);

interface RoundOptions {
  mode?: 'host' | 'container';
  verdict?: string;
  assertions?: { pass: number; fail: number; total: number; failures?: unknown[] };
  logs?: Record<string, string>;
}

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'verify-check-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** The first line of report.md: the verdict, the counts of assertions.json and the head the round checked. */
function reportText(verdict: string, counts: { pass: number; fail: number; total: number }, head: string): string {
  return `PR 7 round 1 verification — **Verdict: ${verdict}** — ${counts.pass}/${counts.total} scripted assertions passed, ${counts.fail} failed. Verified head: \`${head}\`\n`;
}

/** Writes a round the way prepare, start and the reviewer would, and returns the host-held context. */
function writeRound(options: RoundOptions = {}) {
  const mode = options.mode ?? 'host';
  const roundDir = join(root, 'pr7-verify-20261218-000000');
  mkdirSync(roundDir, { recursive: true });
  const approval = mode === 'container'
    ? { mode: 'container', source: 'container-recipe', basis: 'isolation-gate', by: 'omc', permission: 'container', head: HEAD, round: 1, reason: 'container execution' }
    : { mode: 'host', source: 'local-trusted-head', basis: 'maintainer-local-run', by: 'alice', permission: 'write', head: HEAD, round: 1, reason: 'trusted head' };
  const context = {
    schema: 1,
    repo: 'octo/repo',
    pr: 7,
    round: 1,
    roundDir,
    headSha: HEAD,
    baseSha: BASE,
    registrationNonce: 'reg-1',
    executionApproval: approval,
  };
  const contextPath = join(root, 'context.json');
  writeFileSync(contextPath, JSON.stringify(context, null, 2));
  const verdict = options.verdict ?? 'merge-ready';
  const counts = options.assertions ?? { pass: 1, fail: 0, total: 1 };
  writeFileSync(join(roundDir, 'verdict.txt'), `${verdict}\n`);
  writeFileSync(join(roundDir, 'report.md'), reportText(verdict, counts, HEAD));
  writeFileSync(join(roundDir, 'assertions.json'), JSON.stringify(counts));
  if (mode === 'container') {
    writeFileSync(join(roundDir, 'boundary.json'), JSON.stringify({ mode: 'container', detail: 'boundary-gate.json' }));
    writeFileSync(
      join(roundDir, 'boundary-gate.json'),
      JSON.stringify({ mode: 'container', runtime: 'docker', name: 'omc-verify-7', image: 'node:22-bookworm', nonceSha256: sha256(NONCE) }),
    );
  } else {
    writeFileSync(join(roundDir, 'boundary.json'), JSON.stringify(approval));
  }
  if (options.logs) {
    mkdirSync(join(roundDir, 'logs'));
    for (const [name, text] of Object.entries(options.logs)) writeFileSync(join(roundDir, 'logs', name), text);
  }
  return { roundDir, contextPath, digest: sha256(readFileSync(contextPath, 'utf8')) };
}

function check(fixture: ReturnType<typeof writeRound>, overrides: { contextSha256?: string } = {}) {
  return checkRound(fixture.roundDir, { contextPath: fixture.contextPath, contextSha256: overrides.contextSha256 ?? fixture.digest });
}

/** A clone of two commits on top of base; the round's context names base..head of that clone. */
function writeCommitRound(mutations: { productionCommits: string[] }) {
  const fixture = writeRound();
  const clone = join(fixture.roundDir, 'clone');
  mkdirSync(clone);
  const git = (args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: clone, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-q', '-b', 'main']);
  git(['commit', '-q', '--allow-empty', '-m', 'base']);
  const baseSha = git(['rev-parse', 'HEAD']);
  git(['commit', '-q', '--allow-empty', '-m', 'one']);
  const headSha = git(['rev-parse', 'HEAD']);
  const context = JSON.parse(readFileSync(fixture.contextPath, 'utf8'));
  // prepare lists base..head before any PR code runs; the context carries that list.
  writeFileSync(fixture.contextPath, JSON.stringify({ ...context, baseSha, headSha, productionCommits: [headSha] }, null, 2));
  // The round checked the clone's head, so its report names that commit, not the placeholder HEAD of writeRound.
  writeFileSync(join(fixture.roundDir, 'report.md'), reportText('merge-ready', { pass: 1, fail: 0, total: 1 }, headSha));
  writeFileSync(join(fixture.roundDir, 'mutations.json'), JSON.stringify({
    coverageClaim: 'per-commit',
    productionCommits: mutations.productionCommits,
    rows: [{ commit: headSha, mutation: 'm1', caught: true }],
  }));
  return { ...fixture, digest: sha256(readFileSync(fixture.contextPath, 'utf8')), headSha, baseSha };
}

describe('verify-pr checker', () => {
  it('passes a complete merge-ready round', () => {
    const result = check(writeRound());
    expect(result.code).toBe(0);
    expect(result.lines[0]).toBe('verdict: merge-ready');
  });

  it('refuses merge-ready when two assertions failed', () => {
    const result = check(writeRound({
      assertions: {
        pass: 1, fail: 2, total: 3,
        failures: [{ id: 'a', attribution: 'pr' }, { id: 'b', attribution: 'pr' }],
      },
    }));
    expect(result.code).toBe(1);
  });

  it('refuses findings when the only failure is a harness fault', () => {
    const result = check(writeRound({
      verdict: 'findings',
      assertions: { pass: 0, fail: 1, total: 1, failures: [{ id: 'probe', attribution: 'harness' }] },
    }));
    expect(result.code).toBe(1);
  });

  it('refuses a failures ledger whose length differs from fail', () => {
    const result = check(writeRound({
      verdict: 'findings',
      assertions: { pass: 0, fail: 2, total: 2, failures: [{ id: 'a', attribution: 'pr' }] },
    }));
    expect(result.code).toBe(1);
  });

  it('accepts findings backed by a pr failure', () => {
    const result = check(writeRound({
      verdict: 'findings',
      assertions: { pass: 0, fail: 1, total: 1, failures: [{ id: 'a', attribution: 'pr' }] },
    }));
    expect(result.code).toBe(0);
  });

  it('accepts inconclusive when a harness failure is present', () => {
    const result = check(writeRound({
      verdict: 'inconclusive',
      assertions: { pass: 0, fail: 1, total: 1, failures: [{ id: 'probe', attribution: 'harness' }] },
    }));
    expect(result.code).toBe(0);
  });

  it('refuses a context whose digest does not match', () => {
    expect(check(writeRound(), { contextSha256: 'f'.repeat(64) }).code).toBe(1);
  });

  it('refuses an edited copy of boundary.json in the artifacts', () => {
    const fixture = writeRound();
    writeFileSync(join(fixture.roundDir, 'boundary.json'), JSON.stringify({
      mode: 'host', source: 'local-trusted-head', basis: 'maintainer-local-run', by: 'mallory', permission: 'write', head: HEAD, round: 1, reason: 'trusted head',
    }));
    expect(check(fixture).code).toBe(1);
  });

  it('refuses a container log whose nonce does not hash to nonceSha256', () => {
    const result = check(writeRound({
      mode: 'container',
      logs: { 'exec-1.log': 'container-nonce: not-the-nonce\nexit 0\n' },
    }));
    expect(result.code).toBe(1);
  });

  it('accepts a container log whose nonce matches the gate', () => {
    const result = check(writeRound({
      mode: 'container',
      logs: { 'exec-1.log': `container-nonce: ${NONCE}\nexit 0\n` },
    }));
    expect(result.code).toBe(0);
  });

  it('refuses a verdict word that is not in the first line of the report', () => {
    const fixture = writeRound();
    writeFileSync(join(fixture.roundDir, 'report.md'), '# Report\n\nno verdict here\n');
    expect(check(fixture).code).toBe(1);
  });

  it('accepts per-commit coverage that lists every production commit of base..head', () => {
    const fixture = writeCommitRound({ productionCommits: [] });
    writeFileSync(join(fixture.roundDir, 'mutations.json'), JSON.stringify({
      coverageClaim: 'per-commit',
      productionCommits: [fixture.headSha],
      rows: [{ commit: fixture.headSha, mutation: 'm1', caught: true }],
    }));
    expect(check(fixture).code).toBe(0);
  });

  it('refuses per-commit coverage that omits a production commit of base..head', () => {
    const fixture = writeCommitRound({ productionCommits: [] });
    const result = check(fixture);
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toContain('productionCommits does not match git log --no-merges base..head');
  });

  it('takes the commit list from the host-held context, not from refs the PR clone can replace', () => {
    const fixture = writeCommitRound({ productionCommits: [] });
    writeFileSync(join(fixture.roundDir, 'mutations.json'), JSON.stringify({ coverageClaim: 'per-commit', productionCommits: [], rows: [] }));
    // A replace ref written by PR code in the clone would make `git log base..head` list nothing.
    execFileSync('git', ['-C', join(fixture.roundDir, 'clone'), 'update-ref', `refs/replace/${fixture.headSha}`, fixture.baseSha]);
    const result = check(fixture);
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toContain('productionCommits does not match git log --no-merges base..head');
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['missing', undefined],
    ['not all strings', [1]],
  ])('refuses per-commit coverage when the context commit list is %s', (_label, value) => {
    const fixture = writeCommitRound({ productionCommits: [] });
    const context = JSON.parse(readFileSync(fixture.contextPath, 'utf8'));
    if (value === undefined) delete context.productionCommits;
    else context.productionCommits = value;
    writeFileSync(fixture.contextPath, JSON.stringify(context, null, 2));
    const result = check({ ...fixture, digest: sha256(readFileSync(fixture.contextPath, 'utf8')) });
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toContain('needs the commit list');
  });

  it('refuses per-commit coverage that lists an extra commit beyond base..head', () => {
    const fixture = writeCommitRound({ productionCommits: [] });
    writeFileSync(join(fixture.roundDir, 'mutations.json'), JSON.stringify({
      coverageClaim: 'per-commit',
      productionCommits: [fixture.headSha, 'e'.repeat(40)],
      rows: [{ commit: fixture.headSha, mutation: 'm1', caught: true }],
    }));
    const result = check(fixture);
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toContain('productionCommits does not match git log --no-merges base..head');
  });

  it('refuses a mutation row that names a commit outside base..head', () => {
    const fixture = writeCommitRound({ productionCommits: [] });
    writeFileSync(join(fixture.roundDir, 'mutations.json'), JSON.stringify({
      coverageClaim: 'per-commit',
      productionCommits: [fixture.headSha],
      rows: [{ commit: 'f'.repeat(40), mutation: 'm1', caught: true }],
    }));
    const result = check(fixture);
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toContain('outside base..head');
  });

  it('refuses a container round with no container-nonce line in its logs', () => {
    const result = check(writeRound({ mode: 'container' }));
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toContain('no container-nonce line');
  });

  it('does not take a container-nonce line that is not the first line of a log', () => {
    const result = check(writeRound({
      mode: 'container',
      logs: { 'exec-1.log': `exit 0\ncontainer-nonce: ${NONCE}\n` },
    }));
    expect(result.code).toBe(1);
  });

  it('refuses a boundary.json in container form for a host round', () => {
    const fixture = writeRound();
    writeFileSync(join(fixture.roundDir, 'boundary.json'), JSON.stringify({ mode: 'container', detail: 'boundary-gate.json' }));
    expect(check(fixture).code).toBe(1);
  });

  it('refuses assertions whose pass and fail do not add up to total', () => {
    expect(check(writeRound({ assertions: { pass: 1, fail: 0, total: 2 } })).code).toBe(1);
  });

  it('refuses a verdict.txt that disagrees with the verdict on the first line of report.md', () => {
    const fixture = writeRound();
    writeFileSync(join(fixture.roundDir, 'verdict.txt'), 'findings\n');
    const result = check(fixture);
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toContain('first line of report.md');
  });

  it('refuses merge-ready when the round ran no assertions', () => {
    expect(check(writeRound({ assertions: { pass: 0, fail: 0, total: 0 } })).code).toBe(1);
  });

  it('refuses a first line whose counts differ from assertions.json', () => {
    const fixture = writeRound();
    writeFileSync(join(fixture.roundDir, 'report.md'), `**Verdict: merge-ready** — 5/5 scripted assertions passed, 0 failed. Verified head: \`${HEAD}\`\n`);
    const result = check(fixture);
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toContain('counts of assertions.json');
  });

  it('refuses findings when a pr failure sits beside a harness or environment failure', () => {
    const result = check(writeRound({
      verdict: 'findings',
      assertions: { pass: 0, fail: 2, total: 2, failures: [{ id: 'a', attribution: 'pr' }, { id: 'b', attribution: 'environment' }] },
    }));
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toContain('forces inconclusive');
  });

  it('refuses merge-ready when an environment failure is recorded', () => {
    const result = check(writeRound({
      assertions: { pass: 0, fail: 1, total: 1, failures: [{ id: 'probe', attribution: 'environment' }] },
    }));
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toContain('forces inconclusive');
  });

  it('accepts inconclusive when a harness failure is the only failure', () => {
    const result = check(writeRound({
      verdict: 'inconclusive',
      assertions: { pass: 0, fail: 1, total: 1, failures: [{ id: 'probe', attribution: 'harness' }] },
    }));
    expect(result.code).toBe(0);
  });

  it('accepts a container round whose logs run well past 20000 lines when the nonce is the first line', () => {
    const long = `container-nonce: ${NONCE}\n${'npm verbose line\n'.repeat(25000)}exit 0\n`;
    const result = check(writeRound({
      mode: 'container',
      logs: { 'exec-1.log': long, 'exec-2.log': `container-nonce: ${NONCE}\n${'test output\n'.repeat(25000)}exit 0\n` },
    }));
    expect(result.code).toBe(0);
  });

  it('refuses a report whose Verified head is not the head of the context', () => {
    const fixture = writeRound();
    writeFileSync(join(fixture.roundDir, 'report.md'), `PR 7 round 1 verification \u2014 **Verdict: merge-ready** \u2014 1/1 scripted assertions passed, 0 failed. Verified head: \`${'e'.repeat(40)}\`\n`);
    const result = check(fixture);
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toContain('name the context head');
  });

  it('refuses a round directory that the context does not name', () => {
    const fixture = writeRound();
    const context = JSON.parse(readFileSync(fixture.contextPath, 'utf8'));
    context.roundDir = join(root, 'pr7-verify-20261218-000001');
    writeFileSync(fixture.contextPath, JSON.stringify(context, null, 2));
    const result = check({ ...fixture, digest: sha256(readFileSync(fixture.contextPath, 'utf8')) });
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toContain('context.roundDir is not this round directory');
  });

  it('refuses per-commit coverage that lists a commit but has no mutation row for it', () => {
    const fixture = writeCommitRound({ productionCommits: [] });
    writeFileSync(join(fixture.roundDir, 'mutations.json'), JSON.stringify({ coverageClaim: 'per-commit', productionCommits: [fixture.headSha], rows: [] }));
    const result = check(fixture);
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toContain(`no mutation row for production commit ${fixture.headSha}`);
  });
});
