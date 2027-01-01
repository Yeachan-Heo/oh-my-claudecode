import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { startTeamV2 } from '../runtime-v2.js';
import { teamStateRoot } from '../state-paths.js';
import {
  awaitWorkerLaunchAcknowledgement,
  buildWindowsSupervisorInvocation,
  buildWorkerLaunchBootstrapSpec,
  prepareWorkerLaunchAttempt,
  runWorkerLaunchBootstrap,
} from '../worker-launch-ack.js';

// The start resolves the provider binary; the fake gh and the account are the subject here, so a plain path stands in for the CLI.
vi.mock('../cli-detection.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../cli-detection.js')>(),
  resolvePreflightBinaryPath: (agentType: string) => ({ path: `/usr/bin/${agentType}` }),
}));

const ACCOUNT_TOKEN = 'tok-work';
const ACCOUNT_LOGIN = 'work-user';
const UNAVAILABLE = 'omc-account-unavailable';
const LAUNCH_WAIT_TIMEOUT_MS = 15_000;
const START_WINDOW_MS = 8_000;

// Each test gives the launch a fixture project (which is also HOME, so the launch files stay inside it), a directory holding a fake gh
// that goes first on PATH, and a directory for the provider's own report, which is outside the files scanned for the token.
let fixture = '';
let fakeBin = '';
let reportDir = '';
let savedEnv: Record<string, string | undefined> = {};

async function makeDir(prefix: string): Promise<string> {
  return realpathSync.native(await mkdtemp(join(tmpdir(), prefix)));
}

beforeEach(async () => {
  fixture = await makeDir('worker-github-account-');
  fakeBin = await makeDir('worker-github-account-bin-');
  reportDir = await makeDir('worker-github-account-report-');
  savedEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    OMC_STATE_DIR: process.env.OMC_STATE_DIR,
    OMC_TEAM_EXECUTION_BACKEND: process.env.OMC_TEAM_EXECUTION_BACKEND,
    OMC_TEAM_PREFLIGHT: process.env.OMC_TEAM_PREFLIGHT,
    OMC_TEST_REQUIRED_KEY: process.env.OMC_TEST_REQUIRED_KEY,
    PATH: process.env.PATH,
  };
  process.env.HOME = fixture;
  process.env.USERPROFILE = fixture;
  delete process.env.OMC_STATE_DIR;
  delete process.env.OMC_TEAM_EXECUTION_BACKEND;
  process.env.PATH = `${fakeBin}${delimiter}${savedEnv.PATH ?? ''}`;
});

afterEach(async () => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(fixture, { recursive: true, force: true });
  await rm(fakeBin, { recursive: true, force: true });
  await rm(reportDir, { recursive: true, force: true });
});

/** A git repository with one commit on main, so the start finds a branch to read. */
function initLeaderRepo(dir: string): void {
  const identity = {
    ...process.env,
    GIT_AUTHOR_NAME: 'omc-test',
    GIT_AUTHOR_EMAIL: 'omc-test@example.invalid',
    GIT_COMMITTER_NAME: 'omc-test',
    GIT_COMMITTER_EMAIL: 'omc-test@example.invalid',
  };
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), 'fixture\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir, env: identity });
}

/** Gives the fixture project a GitHub account in its git config, as `omc github-account set` does. */
function assignAccount(login = ACCOUNT_LOGIN, host = 'github.com'): void {
  execFileSync('git', ['init', '-q'], { cwd: fixture });
  execFileSync('git', ['config', '--local', 'omc.githubAccount', login], { cwd: fixture });
  execFileSync('git', ['config', '--local', 'omc.githubHost', host], { cwd: fixture });
}

/** Writes the fake gh; its calls are logged to a file so a test can tell whether gh ran at all. */
function installFakeGh(body: string): void {
  const script = join(fakeBin, 'gh');
  writeFileSync(script, `#!/bin/sh\necho "$*" >> "${join(fakeBin, 'calls')}"\n${body}\n`, 'utf8');
  chmodSync(script, 0o755);
}

/** Writes a fake container runtime: it runs the node program given after it, so a container launch needs no runtime on the host. */
function installFakeDocker(): string {
  const script = join(fakeBin, 'docker');
  writeFileSync(script, `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, 'utf8');
  chmodSync(script, 0o755);
  return script;
}

async function ghCalls(): Promise<string | null> {
  return readFile(join(fakeBin, 'calls'), 'utf8').catch(() => null);
}

/** Every file under dir, read as text, so a test can search the launch state for the token. */
async function filesUnder(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await filesUnder(path));
    else if (entry.isFile()) found.push(path);
  }
  return found;
}

interface ProviderReport {
  GH_TOKEN: string | null;
  GH_ENTERPRISE_TOKEN: string | null;
  argv: string[];
}

/**
 * Starts a launch whose provider writes its environment and argv to a report file, and waits for the launch to be acknowledged.
 * The launch itself finishes when the provider exits.
 */
async function startLaunch(options: { binary?: string; providerEnv?: Record<string, string> } = {}) {
  const launchAttempt = await prepareWorkerLaunchAttempt({
    cwd: fixture,
    teamName: 'launch-team',
    workerName: 'worker-1',
    instanceId: randomUUID(),
    paneId: '%2',
    provider: 'codex',
    runtimeCliPath: '/runtime-cli.cjs',
  });
  const report = join(reportDir, 'provider.json');
  const providerScript = `require('node:fs').writeFileSync(${JSON.stringify(report)},JSON.stringify({GH_TOKEN:process.env.GH_TOKEN??null,GH_ENTERPRISE_TOKEN:process.env.GH_ENTERPRISE_TOKEN??null,argv:process.argv}));setTimeout(()=>process.exit(0),200)`;
  const spec = buildWorkerLaunchBootstrapSpec(launchAttempt, [options.binary ?? process.execPath, '-e', providerScript], fixture, {
    releaseAfterSpawn: true,
    providerEnv: options.providerEnv,
  });
  const startedAt = Date.now();
  const bootstrap = runWorkerLaunchBootstrap(spec);
  await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, { timeoutMs: LAUNCH_WAIT_TIMEOUT_MS, pollIntervalMs: 5 }))
    .resolves.toEqual({ ok: true });
  return { spec, bootstrap, report, startedAt };
}

async function readReport(report: string): Promise<ProviderReport> {
  return JSON.parse(await readFile(report, 'utf8')) as ProviderReport;
}

describe.runIf(process.platform !== 'win32')('worker launch with a GitHub account', () => {
  it('gives the provider the account token and keeps it out of the launch state and the argv', async () => {
    assignAccount();
    installFakeGh(`echo ${ACCOUNT_TOKEN}`);
    const { spec, bootstrap, report } = await startLaunch();

    await expect(bootstrap).resolves.toEqual({ outcome: 'ran', exitCode: 0, signal: null });
    const seen = await readReport(report);
    expect(seen.GH_TOKEN).toBe(ACCOUNT_TOKEN);
    expect(JSON.stringify(seen.argv)).not.toContain(ACCOUNT_TOKEN);
    expect(JSON.stringify(spec.provider_env)).not.toContain(ACCOUNT_TOKEN);
    expect(await ghCalls()).toContain(`auth token --hostname github.com --user ${ACCOUNT_LOGIN}`);

    const stateFiles = await filesUnder(fixture);
    expect(stateFiles.length).toBeGreaterThan(0);
    for (const file of stateFiles) {
      expect(await readFile(file, 'utf8'), file).not.toContain(ACCOUNT_TOKEN);
    }
    expect(JSON.stringify(await bootstrap)).not.toContain(ACCOUNT_TOKEN);
  });

  it('gives the provider the token for a GitHub Enterprise host in the enterprise variable', async () => {
    assignAccount(ACCOUNT_LOGIN, 'ghe.example.com');
    installFakeGh(`echo ${ACCOUNT_TOKEN}`);
    const { bootstrap, report } = await startLaunch();

    await expect(bootstrap).resolves.toMatchObject({ outcome: 'ran' });
    const seen = await readReport(report);
    expect(seen.GH_ENTERPRISE_TOKEN).toBe(ACCOUNT_TOKEN);
    expect(seen.GH_TOKEN).toBeNull();
  });

  it('starts the provider inside the start window when gh sleeps for 30 s, with the unavailable value', async () => {
    assignAccount();
    installFakeGh('exec sleep 30');
    const { bootstrap, report, startedAt } = await startLaunch();

    await expect(bootstrap).resolves.toEqual({ outcome: 'ran', exitCode: 0, signal: null });
    expect(Date.now() - startedAt).toBeLessThan(START_WINDOW_MS);
    expect((await readReport(report)).GH_TOKEN).toBe(UNAVAILABLE);
  });

  it('gives the unavailable value when the account lost its login after the team started', async () => {
    assignAccount();
    installFakeGh('exit 1');
    const { bootstrap, report } = await startLaunch();

    await expect(bootstrap).resolves.toMatchObject({ outcome: 'ran' });
    expect((await readReport(report)).GH_TOKEN).toBe(UNAVAILABLE);
  });

  it('gives the unavailable value for an invalid account without calling gh', async () => {
    execFileSync('git', ['init', '-q'], { cwd: fixture });
    execFileSync('git', ['config', '--local', 'omc.githubAccount', 'not a login'], { cwd: fixture });
    execFileSync('git', ['config', '--local', 'omc.githubHost', 'github.com'], { cwd: fixture });
    installFakeGh(`echo ${ACCOUNT_TOKEN}`);
    const { bootstrap, report } = await startLaunch();

    await expect(bootstrap).resolves.toMatchObject({ outcome: 'ran' });
    const seen = await readReport(report);
    expect(seen.GH_TOKEN).toBe(UNAVAILABLE);
    expect(seen.GH_ENTERPRISE_TOKEN).toBe(UNAVAILABLE);
    expect(await ghCalls()).toBeNull();
  });

  it('leaves a project without an account as it was: no gh call and no token in the provider environment', async () => {
    execFileSync('git', ['init', '-q'], { cwd: fixture });
    installFakeGh(`echo ${ACCOUNT_TOKEN}`);
    const { bootstrap, report } = await startLaunch();

    await expect(bootstrap).resolves.toMatchObject({ outcome: 'ran' });
    const seen = await readReport(report);
    expect(seen.GH_TOKEN).toBeNull();
    expect(seen.GH_ENTERPRISE_TOKEN).toBeNull();
    expect(await ghCalls()).toBeNull();
  });

  it('gives a container launch no account token: no gh call, and no token in the provider environment, argv or launch state', async () => {
    assignAccount();
    installFakeGh(`echo ${ACCOUNT_TOKEN}`);
    const { spec, bootstrap, report } = await startLaunch({ binary: installFakeDocker() });

    await expect(bootstrap).resolves.toEqual({ outcome: 'ran', exitCode: 0, signal: null });
    const seen = await readReport(report);
    expect(seen.GH_TOKEN).toBeNull();
    expect(seen.GH_ENTERPRISE_TOKEN).toBeNull();
    expect(JSON.stringify(seen.argv)).not.toContain(ACCOUNT_TOKEN);
    expect(await ghCalls()).toBeNull();
    expect(JSON.stringify(spec.provider_env)).not.toContain(ACCOUNT_TOKEN);
    for (const file of await filesUnder(fixture)) {
      expect(await readFile(file, 'utf8'), file).not.toContain(ACCOUNT_TOKEN);
    }
  });

  it('gives a read-only role worker the account token too, and keeps it out of the launch state', async () => {
    assignAccount();
    installFakeGh(`echo ${ACCOUNT_TOKEN}`);
    const { spec, bootstrap, report } = await startLaunch({ providerEnv: { OMC_TEAM_ROLE: 'critic', OMC_TEAM_READ_GUARD: '1' } });

    await expect(bootstrap).resolves.toMatchObject({ outcome: 'ran' });
    expect((await readReport(report)).GH_TOKEN).toBe(ACCOUNT_TOKEN);
    expect(JSON.stringify(spec.provider_env)).not.toContain(ACCOUNT_TOKEN);
    for (const file of await filesUnder(fixture)) {
      expect(await readFile(file, 'utf8'), file).not.toContain(ACCOUNT_TOKEN);
    }
  });

  it('reads the token of a recovery launch with the environment of its gate, which holds the keyring addresses gh needs', async () => {
    assignAccount();
    installFakeGh(`if [ "$GH_CONFIG_DIR" = /cfg ]; then echo ${ACCOUNT_TOKEN}; else exit 1; fi`);
    const gate = { providerArgv: ['/usr/bin/codex'], env: { GH_CONFIG_DIR: '/cfg' } };
    const { spec, bootstrap, report } = await startLaunch({ providerEnv: { OMC_RECOVERY_GATE_SPEC: JSON.stringify(gate) } });

    await expect(bootstrap).resolves.toMatchObject({ outcome: 'ran' });
    expect((await readReport(report)).GH_TOKEN).toBe(ACCOUNT_TOKEN);
    expect(JSON.stringify(spec.provider_env)).not.toContain(ACCOUNT_TOKEN);
    for (const file of await filesUnder(fixture)) {
      expect(await readFile(file, 'utf8'), file).not.toContain(ACCOUNT_TOKEN);
    }
  });

  it('gives a recovery launch whose gate runs a container runtime no account token, and does not call gh', async () => {
    assignAccount();
    installFakeGh(`echo ${ACCOUNT_TOKEN}`);
    const gate = { providerArgv: ['/usr/bin/docker', 'run'], env: {} };
    const { spec, bootstrap, report } = await startLaunch({ providerEnv: { OMC_RECOVERY_GATE_SPEC: JSON.stringify(gate) } });

    await expect(bootstrap).resolves.toMatchObject({ outcome: 'ran' });
    const seen = await readReport(report);
    expect(seen.GH_TOKEN).toBeNull();
    expect(seen.GH_ENTERPRISE_TOKEN).toBeNull();
    expect(await ghCalls()).toBeNull();
    expect(JSON.stringify(spec.provider_env)).not.toContain(ACCOUNT_TOKEN);
  });

  it('gives a launch with a container execution backend no account token, whatever its provider binary', async () => {
    assignAccount();
    installFakeGh(`echo ${ACCOUNT_TOKEN}`);
    process.env.OMC_TEAM_EXECUTION_BACKEND = 'podman';
    const { spec, bootstrap, report } = await startLaunch();

    await expect(bootstrap).resolves.toMatchObject({ outcome: 'ran' });
    const seen = await readReport(report);
    expect(seen.GH_TOKEN).toBeNull();
    expect(seen.GH_ENTERPRISE_TOKEN).toBeNull();
    expect(await ghCalls()).toBeNull();
    expect(JSON.stringify(spec.provider_env)).not.toContain(ACCOUNT_TOKEN);
  });
});

describe.runIf(process.platform !== 'win32')('team start with a GitHub account', () => {
  it('refuses a start whose account gives no token, before any team state exists', async () => {
    initLeaderRepo(fixture);
    assignAccount();
    installFakeGh('exit 1');

    await expect(startTeamV2({
      teamName: 'account-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'demo', description: 'demo task' }],
      cwd: fixture,
      pluginConfig: {},
    })).rejects.toThrow(`github_account_unavailable: GitHub account ${ACCOUNT_LOGIN} is not available in gh on github.com`);
    expect(await ghCalls()).toContain(`auth token --hostname github.com --user ${ACCOUNT_LOGIN}`);
    expect(existsSync(teamStateRoot(fixture, 'account-team'))).toBe(false);
  });

  it('says on stderr that a container start gives its workers no account, and refuses it before any team state exists', async () => {
    initLeaderRepo(fixture);
    assignAccount();
    installFakeGh(`echo ${ACCOUNT_TOKEN}`);
    mkdirSync(join(fixture, '.claude'), { recursive: true });
    writeFileSync(join(fixture, '.claude', 'omc.jsonc'), JSON.stringify({ requires: { env: ['OMC_TEST_REQUIRED_KEY'] } }));
    process.env.OMC_TEAM_EXECUTION_BACKEND = 'docker';
    process.env.OMC_TEAM_PREFLIGHT = '1';
    delete process.env.OMC_TEST_REQUIRED_KEY;
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await expect(startTeamV2({
        teamName: 'account-team',
        workerCount: 1,
        agentTypes: ['claude'],
        tasks: [{ subject: 'demo', description: 'demo task' }],
        cwd: fixture,
        pluginConfig: {},
      })).rejects.toThrow('OMC_TEST_REQUIRED_KEY is not set');
      const written = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(written).toContain("Workers in containers do not get the project's GitHub account.");
      expect(await ghCalls()).toBeNull();
      expect(existsSync(teamStateRoot(fixture, 'account-team'))).toBe(false);
    } finally {
      stderr.mockRestore();
    }
  });
});

describe('Windows supervisor account environment', () => {
  it('passes extraEnv to the supervisor payload and keeps it out of the digest, the command line and the canonical JSON', async () => {
    const launchAttempt = await prepareWorkerLaunchAttempt({
      cwd: fixture,
      teamName: 'launch-team',
      workerName: 'worker-1',
      instanceId: randomUUID(),
      paneId: '%2',
      provider: 'codex',
      runtimeCliPath: '/runtime-cli.cjs',
    });
    const spec = buildWorkerLaunchBootstrapSpec(launchAttempt, ['codex'], fixture, { platform: 'win32' });
    const invocation = buildWindowsSupervisorInvocation(spec, { SystemRoot: 'C:\\Windows' }, { GH_TOKEN: ACCOUNT_TOKEN });

    if (!invocation.stdinPayload) throw new Error('worker_launch_test_supervisor_payload_missing');
    const payload = JSON.parse(invocation.stdinPayload) as {
      provider_env: Record<string, string>;
      canonical_json: string;
      authority_digest: string;
    };
    expect(payload.provider_env.GH_TOKEN).toBe(ACCOUNT_TOKEN);
    expect(payload.authority_digest).toBe(spec.authority_digest);
    expect(payload.canonical_json).not.toContain(ACCOUNT_TOKEN);
    expect(JSON.stringify(spec.provider_env)).not.toContain(ACCOUNT_TOKEN);
    expect(invocation.command).not.toContain(ACCOUNT_TOKEN);
    expect(invocation.args.join(' ')).not.toContain(ACCOUNT_TOKEN);
  });
});
