import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = join(__dirname, '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'ci', 'release-artifact-acceptance.mjs');
const REPOSITORY = 'Yeachan-Heo/oh-my-claudecode';
const OWNER = 'Yeachan-Heo';
const roots: string[] = [];

type Fixture = { root: string; baseSha: string; headSha: string };
type FixtureOptions = { basePackage?: string | null; headPackage?: string | null };
type RunResult = { status: number | null; stdout: string; stderr: string; output: string };

let outputCounter = 0;

function git(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
}

function commit(root: string, message: string): string {
  git(root, ['add', '-A']);
  git(root, ['commit', '--quiet', '-m', message]);
  return git(root, ['rev-parse', 'HEAD']).trim();
}

function packageJson(version: string): string {
  return `${JSON.stringify({ name: 'fixture-plugin', version }, null, 2)}\n`;
}

function createFixture(options: FixtureOptions = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'omc-release-artifact-acceptance-'));
  roots.push(root);
  git(root, ['init', '--quiet']);
  git(root, ['config', 'user.name', 'Fixture']);
  git(root, ['config', 'user.email', 'fixture@example.test']);

  writeFileSync(join(root, 'source.txt'), 'base\n');
  const basePackage = options.basePackage === undefined ? packageJson('1.0.0') : options.basePackage;
  if (basePackage !== null) writeFileSync(join(root, 'package.json'), basePackage);
  const baseSha = commit(root, 'base');

  writeFileSync(join(root, 'source.txt'), 'head\n');
  const headPackage = options.headPackage === undefined ? packageJson('1.0.1') : options.headPackage;
  if (headPackage === null) rmSync(join(root, 'package.json'), { force: true });
  else writeFileSync(join(root, 'package.json'), headPackage);
  const headSha = commit(root, 'head');

  return { root, baseSha, headSha };
}

function run(fixture: Fixture, overrides: Record<string, string | null> = {}): RunResult {
  const outputPath = join(fixture.root, `.github-output-${outputCounter++}`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    BASE_SHA: fixture.baseSha,
    HEAD_SHA: fixture.headSha,
    BASE_REF: 'main',
    HEAD_REPO: REPOSITORY,
    AUTHOR_LOGIN: OWNER,
    REPOSITORY,
    REPOSITORY_OWNER: OWNER,
    FRESHNESS_RESULT: 'success',
    GITHUB_OUTPUT: outputPath,
  };
  for (const [name, value] of Object.entries(overrides)) {
    if (value === null) delete env[name];
    else env[name] = value;
  }
  const result = spawnSync(process.execPath, [SCRIPT], {
    cwd: fixture.root,
    encoding: 'utf8',
    env,
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    output: existsSync(outputPath) ? readFileSync(outputPath, 'utf8') : '',
  };
}

function expectDecision(result: RunResult, accept: boolean, reason: RegExp): void {
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  expect(result.output).toBe(`accept=${accept ? 'true' : 'false'}\n`);
  const expected = `accept=${accept ? 'true' : 'false'}`;
  const lines = result.stdout.trimEnd().split('\n');
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(new RegExp(`^${expected}: `));
  expect(lines[0]).toMatch(reason);
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

describe('release artifact acceptance decision', () => {
  it('accepts an owner release PR into main whose version changed', () => {
    const fixture = createFixture();
    expectDecision(
      run(fixture),
      true,
      /changed version "1\.0\.0" -> "1\.0\.1".*Release Build Freshness succeeded/,
    );
  });

  it('wires the candidate-side decision to the script env vars', () => {
    const workflow = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
    const start = workflow.indexOf('  no-committed-build-artifacts:');
    const end = workflow.indexOf('\n  multirepo-paths-gate:');
    const job = workflow.slice(start, end);
    expect(job).toContain('run: node scripts/ci/release-artifact-acceptance.mjs');
    // A pull request head older than the script skips the decision and gets the ordinary hold.
    expect(job).toContain("if: hashFiles('scripts/ci/release-artifact-acceptance.mjs') != ''");
    expect(job).toContain("if: steps.release-freshness.outputs.accept != 'true'");
    expect(job).toContain('BASE_SHA: ${{ github.event.pull_request.base.sha }}');
    expect(job).toContain('HEAD_SHA: ${{ github.event.pull_request.head.sha }}');
    expect(job).toContain('BASE_REF: ${{ github.event.pull_request.base.ref }}');
    expect(job).toContain('HEAD_REPO: ${{ github.event.pull_request.head.repo.full_name }}');
    expect(job).toContain('AUTHOR_LOGIN: ${{ github.event.pull_request.user.login }}');
    expect(job).toContain('REPOSITORY: ${{ github.repository }}');
    expect(job).toContain('REPOSITORY_OWNER: ${{ github.repository_owner }}');
    expect(job).toContain('FRESHNESS_RESULT: ${{ needs.release-build-freshness.result }}');
    expect(job).toContain('not an authorization');
    expect(job).not.toContain('BASE_VERSION=$(git show');
  });

  const rejectionCases: Array<{
    scenario: string;
    overrides: Record<string, string | null>;
    reason: RegExp;
  }> = [
    {
      scenario: 'a fork head repository',
      overrides: { HEAD_REPO: 'contributor/oh-my-claudecode' },
      reason: /head repository .* does not match repository/,
    },
    {
      scenario: 'another author',
      overrides: { AUTHOR_LOGIN: 'contributor' },
      reason: /is not the repository owner/,
    },
    {
      scenario: 'a base other than main',
      overrides: { BASE_REF: 'dev' },
      reason: /base ref is not main/,
    },
    {
      scenario: 'a freshness failure',
      overrides: { FRESHNESS_RESULT: 'failure' },
      reason: /Release Build Freshness result is "failure"/,
    },
    {
      scenario: 'a skipped freshness result',
      overrides: { FRESHNESS_RESULT: 'skipped' },
      reason: /Release Build Freshness result is "skipped"/,
    },
    {
      scenario: 'a cancelled freshness result',
      overrides: { FRESHNESS_RESULT: 'cancelled' },
      reason: /Release Build Freshness result is "cancelled"/,
    },
    {
      scenario: 'an empty freshness result',
      overrides: { FRESHNESS_RESULT: '' },
      reason: /FRESHNESS_RESULT is missing/,
    },
  ];

  it.each(rejectionCases)('rejects $scenario', ({ overrides, reason }) => {
    const fixture = createFixture();
    expectDecision(run(fixture, overrides), false, reason);
  });

  it('rejects an unchanged version', () => {
    const fixture = createFixture({ headPackage: packageJson('1.0.0') });
    expectDecision(run(fixture), false, /version is unchanged at "1\.0\.0"/);
  });

  const packageCases: Array<{
    scenario: string;
    options: FixtureOptions;
    reason: RegExp;
  }> = [
    {
      scenario: 'a malformed base package.json',
      options: { basePackage: '{"version":' },
      reason: /base package\.json is not valid JSON/,
    },
    {
      scenario: 'a malformed head package.json',
      options: { headPackage: '{"version":' },
      reason: /head package\.json is not valid JSON/,
    },
    {
      scenario: 'a non-string base version',
      options: { basePackage: '{"version":5}' },
      reason: /base package\.json has an invalid version/,
    },
    {
      scenario: 'an empty head version',
      options: { headPackage: '{"version":""}' },
      reason: /head package\.json has an invalid version/,
    },
    {
      scenario: 'a missing base package.json',
      options: { basePackage: null },
      reason: /base package\.json is unreadable/,
    },
    {
      scenario: 'a missing head package.json',
      options: { headPackage: null },
      reason: /head package\.json is unreadable/,
    },
  ];

  it.each(packageCases)('rejects $scenario', ({ options, reason }) => {
    const fixture = createFixture(options);
    expectDecision(run(fixture), false, reason);
  });

  const requiredInputs = [
    'BASE_SHA',
    'HEAD_SHA',
    'BASE_REF',
    'HEAD_REPO',
    'AUTHOR_LOGIN',
    'REPOSITORY',
    'REPOSITORY_OWNER',
    'FRESHNESS_RESULT',
  ];

  it.each(requiredInputs.map(name => ({ name })))('rejects missing $name', ({ name }) => {
    const fixture = createFixture();
    expectDecision(run(fixture, { [name]: null }), false, new RegExp(`${name} is missing`));
  });

  const malformedInputs: Array<{ name: string; value: string }> = [
    { name: 'BASE_SHA', value: 'not-a-sha' },
    { name: 'HEAD_SHA', value: 'A'.repeat(40) },
    { name: 'BASE_REF', value: ' main' },
    { name: 'HEAD_REPO', value: 'owner/repo/extra' },
    { name: 'AUTHOR_LOGIN', value: 'bad login' },
    { name: 'REPOSITORY', value: 'owner-only' },
    { name: 'REPOSITORY_OWNER', value: 'owner/name' },
    { name: 'FRESHNESS_RESULT', value: 'success ' },
  ];

  it.each(malformedInputs)('rejects malformed $name', ({ name, value }) => {
    const fixture = createFixture();
    expectDecision(run(fixture, { [name]: value }), false, new RegExp(`${name} is malformed`));
  });

  it.each(['BASE_SHA', 'HEAD_SHA'])('rejects an unavailable commit object for %s', name => {
    const fixture = createFixture();
    expectDecision(
      run(fixture, { [name]: '0'.repeat(40) }),
      false,
      /package\.json is unreadable/,
    );
  });

  it('fails closed when GITHUB_OUTPUT is unavailable', () => {
    const fixture = createFixture();
    const result = run(fixture, { GITHUB_OUTPUT: null });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('GITHUB_OUTPUT is missing');
    expect(result.stdout).toContain('accept=false: GITHUB_OUTPUT is missing');
    expect(result.stdout.trimEnd().split('\n')).toHaveLength(1);
  });
});
