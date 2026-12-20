import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
const metadata = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8'));
const documentedScript = readFileSync(join(repositoryRoot, 'skills/stacked-delivery/SKILL.md'), 'utf8')
  .split("<<'NODE'\n")[1].split('\nNODE')[0];
const authorIds = ['actor:author'];
const verifierId = 'actor:reviewer';
const baseRef = 'HEAD';
const maxAgeMs = '3600000';
const UNIT = 'node --test';
const TYPECHECK = 'npm run typecheck';
const LIVE = 'node scripts/live-check.mjs --flow checkout';
const unitPolicy = { requiredCommands: [UNIT] };
const livePolicy = { requiredCommands: [UNIT], liveCommands: [LIVE] };
const directories: string[] = [];

function fixture(): string {
  const parent = join(repositoryRoot, '.omc');
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, 'stacked-delivery-invocation-'));
  directories.push(directory);
  writeFileSync(join(directory, 'package.json'), '{"private":true,"type":"module"}\n');
  return directory;
}

function invoke(cwd: string, requirements: unknown, roots: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [
    '--input-type=module', '-', join(cwd, 'receipt.json'), baseRef,
    verifierId, JSON.stringify(authorIds), maxAgeMs, JSON.stringify(requirements),
  ], {
    cwd,
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: '', OMC_PLUGIN_ROOT: '', ...roots },
    input: documentedScript,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
  });
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
  }).trim();
}

type Committed = { directory: string; baseSha: string; headSha: string; repositoryId: string };

function committedFixture(): Committed {
  const directory = fixture();
  git(directory, '-c', 'init.defaultBranch=main', 'init', '--quiet');
  writeFileSync(join(directory, 'source.txt'), 'committed source\n');
  git(directory, 'add', 'source.txt');
  git(directory, '-c', 'user.name=Synthetic Fixture Author', '-c', 'user.email=fixture-author@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
    'commit', '--quiet', '--no-verify', '-m', 'owned fixture base');
  const baseSha = git(directory, 'rev-parse', 'HEAD^{commit}');
  writeFileSync(join(directory, 'source.txt'), 'committed source\nsecond line\n');
  writeFileSync(join(directory, '.gitignore'), '/compiled-dist\n/node_modules\n/state\n/receipt.json\n/package.json\n');
  git(directory, 'add', 'source.txt', '.gitignore');
  git(directory, '-c', 'user.name=Synthetic Fixture Author', '-c', 'user.email=fixture-author@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
    'commit', '--quiet', '--no-verify', '-m', 'owned fixture head');
  const headSha = git(directory, 'rev-parse', 'HEAD^{commit}');
  const repositoryId = 'git-common-dir:' + realpathSync(git(directory, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  expect(git(directory, 'status', '--porcelain', '--untracked-files=normal')).toBe('');
  return { directory, baseSha, headSha, repositoryId };
}

type Check = { command: string; startedAt?: string; finishedAt?: string };
type ReceiptOptions = {
  verdict?: string;
  checks?: Check[];
  baseSha?: string;
  headSha?: string;
  repositoryId?: string;
  verifierId?: string;
  authorIds?: string[];
};

function receipt(facts: Committed, options: ReceiptOptions = {}) {
  const start = Date.now() - 60_000;
  const checks = options.checks ?? [{ command: UNIT }, { command: TYPECHECK }];
  const dated = checks.map((check, index) => ({
    command: check.command,
    executed: true,
    exitCode: 0,
    startedAt: check.startedAt ?? new Date(start + index * 1_000).toISOString().replace('.000Z', 'Z'),
    finishedAt: check.finishedAt ?? new Date(start + index * 1_000 + 500).toISOString().replace('.000Z', 'Z'),
    evidence: { artifact: 'verification/declared.log', sha256: 'c'.repeat(64) },
  }));
  const last = dated.at(-1)!;
  return {
    schemaVersion: 1,
    repositoryId: options.repositoryId ?? facts.repositoryId,
    baseSha: options.baseSha ?? facts.headSha,
    headSha: options.headSha ?? facts.headSha,
    source: 'committed-head',
    authorIds: options.authorIds ?? authorIds,
    verifierId: options.verifierId ?? verifierId,
    verificationMode: 'non-author',
    verifiedAt: new Date(Date.parse(last.finishedAt) + 1_000).toISOString().replace('.000Z', 'Z'),
    verdict: options.verdict ?? 'unit-test-verified',
    checks: dated,
  };
}

function writeReceipt(directory: string, value: unknown): string {
  const path = join(directory, 'receipt.json');
  writeFileSync(path, JSON.stringify(value));
  return path;
}

/**
 * Compile the current source into an owned copy. The fixture package keeps the
 * real export map but points its import entry at that copy, so the documented
 * snippet runs the actual ledger and assessor modules without emitting to the
 * repository's dist. Compilation keeps the repository as the source root, so
 * the emitted tree keeps each module's relative position; the shared
 * scripts/lib module is linked at its expected relative path.
 */
async function compiledFixture(): Promise<Committed & { dist: string }> {
  const facts = committedFixture();
  const build = join(facts.directory, 'compiled-dist');
  const dist = build;
  const result = spawnSync(process.execPath, [
    join(repositoryRoot, 'node_modules/typescript/bin/tsc'),
    '--target', 'ES2022', '--module', 'NodeNext', '--moduleResolution', 'NodeNext',
    '--lib', 'ES2023', '--types', 'node', '--typeRoots', join(repositoryRoot, 'node_modules/@types'),
    '--strict', '--skipLibCheck', '--esModuleInterop',
    '--forceConsistentCasingInFileNames', '--resolveJsonModule',
    '--rootDir', repositoryRoot, '--outDir', build,
    join(repositoryRoot, 'src/features/verification-ledger/index.ts'),
  ], { cwd: facts.directory, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
  expect(result.status, result.stderr).toBe(0);
  expect(existsSync(join(dist, 'src/features/verification-ledger/index.js'))).toBe(true);
  expect(existsSync(join(dist, 'src/features/verification-ledger/assessment.js'))).toBe(true);
  const installed = join(facts.directory, 'node_modules', metadata.name);
  mkdirSync(installed, { recursive: true });
  writeFileSync(join(installed, 'package.json'), JSON.stringify({ name: metadata.name, type: 'module', exports: { '.': { import: './dist/index.js' } } }));
  mkdirSync(join(installed, 'dist'));
  symlinkSync(join(dist, 'src/features'), join(installed, 'dist/features'), process.platform === 'win32' ? 'junction' : 'dir');
  // The shared scripts/lib module is not TypeScript, so link the committed source.
  mkdirSync(join(dist, 'scripts'), { recursive: true });
  symlinkSync(join(repositoryRoot, 'scripts/lib'), join(dist, 'scripts/lib'), process.platform === 'win32' ? 'junction' : 'dir');
  return { ...facts, dist: join(dist, 'src') };
}

function ledgerFiles(state: string): string[] {
  if (!existsSync(state)) return [];
  return readdirSync(state, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name === 'verification-ledger.tsv')
    .map(entry => join(entry.parentPath, entry.name));
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('stacked-delivery documented invocation', () => {
  it('resolves the actual installed import-only export map and reaches repository preflight without plugin-root variables', () => {
    const directory = fixture();
    const modules = join(directory, 'node_modules');
    mkdirSync(modules);
    symlinkSync(repositoryRoot, join(modules, metadata.name), process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => createRequire(join(directory, 'package.json')).resolve(metadata.name + '/package.json'))
      .toThrow(expect.objectContaining({ code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }));
    const resolution = spawnSync(process.execPath, [
      '--input-type=module', '--eval', 'console.log(import.meta.resolve(process.argv[1]))', metadata.name,
    ], { cwd: directory, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    expect(resolution.status, resolution.stderr).toBe(0);
    expect(realpathSync(fileURLToPath(resolution.stdout.trim())))
      .toBe(realpathSync(join(repositoryRoot, metadata.exports['.'].import)));
    const run = invoke(directory, unitPolicy);
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('run from the repository root');
    expect(run.stderr).not.toContain('cannot resolve installed OMC root');
    expect(run.stdout).toBe('');
  });

  it.each(['CLAUDE_PLUGIN_ROOT', 'OMC_PLUGIN_ROOT'])('retains an explicit %s and reaches dirty-checkout rejection', variable => {
    const directory = fixture();
    const gitDirectory = git(repositoryRoot, 'rev-parse', '--absolute-git-dir');
    const run = invoke(directory, unitPolicy, {
      [variable]: repositoryRoot,
      GIT_DIR: gitDirectory, GIT_WORK_TREE: directory, GIT_OPTIONAL_LOCKS: '0',
      ...(variable === 'CLAUDE_PLUGIN_ROOT' ? { OMC_PLUGIN_ROOT: join(directory, 'missing') } : {}),
    });
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('committed-head verification requires a clean checkout');
    expect(run.stdout).toBe('');
  });

  it('appends and then reads back a trusted-policy receipt from the actual compiled ledger and assessor modules', async () => {
    const facts = await compiledFixture();
    const state = join(facts.directory, 'state');
    writeReceipt(facts.directory, receipt(facts));
    const run = invoke(facts.directory, unitPolicy, { OMC_STATE_DIR: state });
    expect(run.error).toBeUndefined();
    expect(run.status, run.stderr).toBe(0);
    // The snippet resolves BASE_REF=HEAD, so the exact base and head are the fixture head.
    expect(JSON.parse(run.stdout)).toMatchObject({ verifierId, baseSha: facts.headSha, headSha: facts.headSha });
    const [path] = ledgerFiles(state);
    expect(path).toBeDefined();
    const api = await import(pathToFileURL(join(facts.dist, 'features/verification-ledger/index.js')).href);
    const [persisted] = await api.readVerificationReceipts(path);
    const current = {
      repositoryId: facts.repositoryId, baseSha: facts.headSha, headSha: facts.headSha, source: 'committed-head',
      authorIds, verifierId, verificationMode: 'non-author', now: new Date().toISOString(), maxAgeMs: Number(maxAgeMs),
    };
    expect(api.assessVerificationReceipt(persisted, current, unitPolicy)).toMatchObject({ accepted: true });
  });

  it.each([
    ['a missing required command', { requiredCommands: [UNIT, TYPECHECK] }, { checks: [{ command: UNIT }] }, 'missing-required-checks'],
    ['a missing live command', livePolicy, { checks: [{ command: UNIT }], verdict: 'live-ui-verified' }, 'missing-live-checks'],
    ['a live marker without the declared live check', livePolicy, { verdict: 'live-ui-verified' }, 'missing-live-checks'],
    ['a non-live verdict under a live policy', livePolicy, { checks: [{ command: UNIT }, { command: LIVE }] }, 'live-verdict-required'],
  ])('denies %s before creating ledger state', async (_name, policy, options, reason) => {
    const facts = await compiledFixture();
    const state = join(facts.directory, 'state');
    writeReceipt(facts.directory, receipt(facts, options as ReceiptOptions));
    const run = invoke(facts.directory, policy, { OMC_STATE_DIR: state });
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(reason);
    expect(run.stdout).toBe('');
    expect(ledgerFiles(state)).toEqual([]);
  });

  it.each([
    ['a changed base', (facts: Committed) => receipt(facts, { baseSha: facts.baseSha })],
    ['a changed head', (facts: Committed) => receipt(facts, { headSha: facts.baseSha })],
    ['a changed repository', (facts: Committed) => receipt(facts, { repositoryId: 'git-common-dir:synthetic-other' })],
    ['a self verifier claimed as non-author', (facts: Committed) => receipt(facts, { verifierId: authorIds[0] })],
  ])('rejects %s before creating ledger state', async (_name, make) => {
    const facts = await compiledFixture();
    const state = join(facts.directory, 'state');
    writeReceipt(facts.directory, make(facts));
    const run = invoke(facts.directory, unitPolicy, { OMC_STATE_DIR: state });
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(ledgerFiles(state)).toEqual([]);
  });

  it('rejects a dirty committed-head checkout without changing an existing ledger', async () => {
    const facts = await compiledFixture();
    const state = join(facts.directory, 'state');
    writeReceipt(facts.directory, receipt(facts));
    const seeded = invoke(facts.directory, unitPolicy, { OMC_STATE_DIR: state });
    expect(seeded.status, seeded.stderr).toBe(0);
    const [path] = ledgerFiles(state);
    const before = readFileSync(path);
    writeFileSync(join(facts.directory, 'source.txt'), 'uncommitted change\n');
    const run = invoke(facts.directory, unitPolicy, { OMC_STATE_DIR: state });
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('committed-head verification requires a clean checkout');
    expect(readFileSync(path)).toEqual(before);
  });
});
