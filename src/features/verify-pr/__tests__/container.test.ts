import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execInRound, stopRound, scanArtifacts, startContainer } from '../container.js';
import { consentPath, prepareRound, type PrepareContext } from '../prepare.js';
import { installFakeTools, makeOrigin, prependPath, prViewJson, readDockerCalls, setGhRules, type GitOrigin } from './fakes.js';

let root: string;
let binDir: string;
let containerHome: string;
let roundDir: string;
let omcRoot: string;
let origin: GitOrigin;
let restorePath: () => void;
const SECRET_NAMES = ['ANTHROPIC_API_KEY', 'GH_TOKEN', 'GITHUB_TOKEN'];
const savedSecrets: Record<string, string | undefined> = {};

beforeEach(() => {
  // The round's consent lives in the OMC state directory under this root, so the root is in the home directory.
  root = mkdtempSync(join(homedir(), 'verify-container-'));
  binDir = join(root, 'bin');
  containerHome = join(root, 'container-home');
  mkdirSync(containerHome, { recursive: true });
  installFakeTools(binDir, containerHome);
  restorePath = prependPath(binDir);
  roundDir = join(root, 'pr7-verify-20261218-000000');
  omcRoot = join(root, 'omc');
  origin = makeOrigin(root);
  mkdirSync(join(roundDir, 'clone'), { recursive: true });
  for (const name of SECRET_NAMES) {
    savedSecrets[name] = process.env[name];
    process.env[name] = `${name.toLowerCase()}-value`;
  }
});

afterEach(() => {
  restorePath();
  for (const name of SECRET_NAMES) {
    if (savedSecrets[name] === undefined) delete process.env[name];
    else process.env[name] = savedSecrets[name];
  }
  rmSync(root, { recursive: true, force: true });
});

function context(): PrepareContext {
  return {
    schema: 1,
    repo: 'octo/repo',
    pr: 7,
    round: 1,
    roundDir,
    headSha: 'a'.repeat(40),
    baseSha: 'b'.repeat(40),
    registrationNonce: 'reg-1',
    productionCommits: [],
    executionApproval: { mode: 'container', source: 'container-recipe', basis: 'isolation-gate', by: 'omc', permission: 'container', head: 'a'.repeat(40), round: 1, reason: 'container execution' },
  };
}

function runArgs(): string[] {
  const run = readDockerCalls(binDir).find((call) => call.args[0] === 'run');
  expect(run).toBeDefined();
  return run!.args;
}

describe('verify-pr container', () => {
  it('starts the container with the hardening flags and no secret, privilege or socket', () => {
    startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    const args = runArgs();
    expect(args[args.indexOf('--cap-drop') + 1]).toBe('ALL');
    expect(args).toContain('no-new-privileges');
    expect(args[args.indexOf('--user') + 1]).toBe('1000:1000');
    expect(args).toContain('node:22-bookworm');
    expect(args.slice(-2)).toEqual(['sleep', 'infinity']);
    expect(args).not.toContain('--privileged');
    expect(args.some((arg) => arg.includes('docker.sock'))).toBe(false);
    for (const name of SECRET_NAMES) {
      expect(args).not.toContain(name);
      expect(args.some((arg) => arg.startsWith(`${name}=`))).toBe(false);
    }
  });

  it('starts the container detached, so the start call returns while the container keeps running', () => {
    startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    expect(runArgs().slice(0, 2)).toEqual(['run', '-d']);
  });

  it('mounts only the PR clone, read-write, and nothing else', () => {
    startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    const args = runArgs();
    const clone = join(roundDir, 'clone');
    const mounts = args.flatMap((arg, index) => (args[index - 1] === '-v' ? [arg] : []));
    expect(mounts).toEqual([`${clone}:${clone}:rw`]);
    expect(args[args.indexOf('-w') + 1]).toBe(clone);
  });

  it('forwards only the allowlisted environment into the container, and not the host PATH', () => {
    startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    const args = runArgs();
    const forwarded = args.flatMap((arg, index) => (args[index - 1] === '-e' ? [arg] : []));
    expect(forwarded).toEqual(['HOME=/tmp/home', 'LANG', 'CI=1']);
    expect(args.some((arg) => arg === 'PATH' || arg.startsWith('PATH='))).toBe(false);
  });

  it('keeps secrets out of the docker client process environment', () => {
    startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    for (const call of readDockerCalls(binDir)) {
      for (const name of SECRET_NAMES) expect(call.envKeys).not.toContain(name);
    }
  });

  it('writes a 32-byte nonce into the container and keeps only its hash in the gate', () => {
    const gate = startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    const nonce = readFileSync(join(containerHome, '.omc-verify-nonce'), 'utf8').trim();
    expect(nonce).toMatch(/^[0-9a-f]{64}$/);
    expect(gate.nonceSha256).toBe(createHash('sha256').update(nonce).digest('hex'));
    const onDisk = JSON.parse(readFileSync(join(roundDir, 'boundary-gate.json'), 'utf8'));
    expect(onDisk.nonceSha256).toBe(gate.nonceSha256);
    expect(JSON.stringify(onDisk)).not.toContain(nonce);
    expect(JSON.parse(readFileSync(join(roundDir, 'boundary.json'), 'utf8')).mode).toBe('container');
  });

  it('runs a command in the container, records its exit code and the nonce line in the log', async () => {
    startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    const result = await execInRound({ omcRoot, roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(1)'] });
    expect(result.exitCode).toBe(1);
    const nonce = readFileSync(join(containerHome, '.omc-verify-nonce'), 'utf8').trim();
    const log = readFileSync(join(roundDir, 'logs', result.logFile), 'utf8');
    expect(log).toContain(`container-nonce: ${nonce}`);
  });

  it('refuses to exec when the nonce in the container was replaced', async () => {
    startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    writeFileSync(join(containerHome, '.omc-verify-nonce'), 'f'.repeat(64));
    await expect(execInRound({ omcRoot, roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] })).rejects.toThrow(/nonce/);
  });

  it('refuses a gate whose runtime is not docker or podman, before any docker exec', async () => {
    startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    const gate = JSON.parse(readFileSync(join(roundDir, 'boundary-gate.json'), 'utf8'));
    writeFileSync(join(roundDir, 'boundary-gate.json'), JSON.stringify({ ...gate, runtime: 'sh' }));
    const before = readDockerCalls(binDir).length;
    await expect(execInRound({ omcRoot, roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] })).rejects.toThrow(/docker or podman/);
    expect(readDockerCalls(binDir)).toHaveLength(before);
  });

  it('flags an artifact that carries a secret-like token and names the file', () => {
    writeFileSync(join(roundDir, 'report.md'), 'token sk-ant-abcdef1234567890XYZ leaked\n');
    expect(scanArtifacts(roundDir, context())).toEqual(['report.md']);
  });

  it('keeps git object ids the round context names, and still flags a real secret beside them', () => {
    const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    const ctx = { ...context(), headSha: sha, productionCommits: [sha] };
    const firstLine = `PR 7 round 1 verification — **Verdict: merge-ready** — 1/1 scripted assertions passed, 0 failed. Verified head: \`${sha}\``;
    writeFileSync(join(roundDir, 'report.md'), `${firstLine}\n`);
    writeFileSync(join(roundDir, 'mutations.json'), JSON.stringify({ coverageClaim: 'per-commit', productionCommits: [sha], rows: [{ commit: sha, mutation: 'm1', caught: true }] }));
    expect(scanArtifacts(roundDir, ctx)).toEqual([]);
    writeFileSync(join(roundDir, 'report.md'), `${firstLine}\ntoken sk-ant-abcdef1234567890XYZ leaked\n`);
    expect(scanArtifacts(roundDir, ctx)).toEqual(['report.md']);
  });

  it('flags a 40- or 64-digit hex string that the round context does not name', () => {
    const unknown40 = 'fedcba9876543210fedcba9876543210fedcba98';
    const unknown64 = '0123456789abcdef'.repeat(4);
    writeFileSync(join(roundDir, 'report.md'), `key ${unknown40}\n`);
    expect(scanArtifacts(roundDir, context())).toEqual(['report.md']);
    writeFileSync(join(roundDir, 'report.md'), `key ${unknown64}\n`);
    expect(scanArtifacts(roundDir, context())).toEqual(['report.md']);
    writeFileSync(join(roundDir, 'report.md'), `base ${'b'.repeat(40)} head ${'a'.repeat(40)}\n`);
    expect(scanArtifacts(roundDir, context())).toEqual([]);
  });

  it('passes clean artifacts', () => {
    writeFileSync(join(roundDir, 'report.md'), 'no secrets here\n');
    expect(scanArtifacts(roundDir, context())).toEqual([]);
  });

  it('flags a container-nonce line whose value is not the gate nonce', () => {
    writeFileSync(join(roundDir, 'boundary-gate.json'), JSON.stringify({ nonceSha256: 'a'.repeat(64) }));
    writeFileSync(join(roundDir, 'report.md'), 'container-nonce: sk-ant-abcdef1234567890XYZ\n');
    expect(scanArtifacts(roundDir, context())).toEqual(['report.md']);
  });

  it('scans the string values of assertions.json and not its keys', () => {
    writeFileSync(join(roundDir, 'assertions.json'), JSON.stringify({ pass: 1, fail: 0, total: 1, failures: [], note: 'token sk-ant-abcdef1234567890XYZ' }));
    expect(scanArtifacts(roundDir, context())).toEqual(['assertions.json']);
  });

  it('times a command out inside the container and records exit 124', async () => {
    startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    const result = await execInRound({ omcRoot, roundDir, timeoutSec: 1, argv: ['node', '-e', 'setTimeout(() => {}, 60000)'] });
    expect(result.exitCode).toBe(124);
    const log = readFileSync(join(roundDir, 'logs', result.logFile), 'utf8');
    expect(log).toContain('timed out after 1s');
  });

  it('stops a timed-out command itself, so it writes nothing after its limit', async () => {
    startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    const late = join(root, 'late.txt');
    const result = await execInRound({
      omcRoot,
      roundDir,
      timeoutSec: 1,
      argv: ['node', '-e', `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(late)}, 'late'), 2000)`],
    });
    expect(result.exitCode).toBe(124);
    // Long enough for a command that survived its limit to reach its write.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(existsSync(late)).toBe(false);
  });

  it('reports a missing container runtime as a start failure', () => {
    expect(() => startContainer({ context: context(), runtime: 'omc-no-such-runtime' as unknown as 'podman', uid: 1000, gid: 1000 }))
      .toThrow(/container start failed/);
  });

  it('removes the container when the nonce cannot be written', () => {
    rmSync(containerHome, { recursive: true, force: true });
    writeFileSync(containerHome, 'not a directory');
    expect(() => startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 })).toThrow(/nonce write failed/);
    expect(readDockerCalls(binDir).some((call) => call.args[0] === 'rm')).toBe(true);
    expect(existsSync(join(roundDir, 'boundary-gate.json'))).toBe(false);
  });

  it('runs the command through docker exec in the PR clone, bounded by timeout inside the container', async () => {
    const gate = startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    await execInRound({ omcRoot, roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] });
    const last = readDockerCalls(binDir).at(-1);
    expect(last?.args).toEqual(['exec', '-w', join(roundDir, 'clone'), gate.name, 'timeout', '-k', '5', '30', 'node', '-e', 'process.exit(0)']);
  });

  it('removes the container by its gate name on stop', () => {
    const gate = startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    stopRound(roundDir, omcRoot);
    expect(readDockerCalls(binDir).at(-1)?.args).toEqual(['rm', '-f', gate.name]);
  });
});

describe('verify-pr host and vm rounds', () => {
  /** Prepares a real round with --trust-pr-head, which writes the consent record and boundary.json, and makes it the round. */
  function hostRound(mode: 'host' | 'vm'): PrepareContext {
    setGhRules(binDir, [
      { match: 'pr view', stdout: prViewJson(origin) },
      { match: 'api user', stdout: 'alice\n' },
      { match: 'collaborators/alice/permission', stdout: '{"permission":"admin"}\n' },
      { match: 'issues/7/comments', stdout: '11\n' },
    ]);
    const result = prepareRound({
      pr: 7,
      repo: 'octo/repo',
      execution: mode,
      trustPrHead: true,
      contextOut: join(root, `context-${mode}.json`),
      cloneUrl: origin.url,
      omcRoot,
      cacheRoot: join(root, 'cache'),
    });
    roundDir = result.roundDir;
    return result.context;
  }

  it('refuses start for a host round, so the round keeps its approved mode', () => {
    const hostCtx = hostRound('host');
    expect(() => startContainer({ context: hostCtx, runtime: 'docker', uid: 1000, gid: 1000 })).toThrow(/container rounds only/);
    expect(readDockerCalls(binDir)).toEqual([]);
    expect(JSON.parse(readFileSync(join(roundDir, 'boundary.json'), 'utf8')).mode).toBe('host');
  });

  it('runs exec on this machine in the PR clone, writes its numbered log, and makes no docker call', async () => {
    hostRound('vm');
    const result = await execInRound({ omcRoot, roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.stdout.write(process.cwd()); process.exit(3)'] });
    expect(result).toEqual({ exitCode: 3, logFile: 'exec-1.log' });
    const log = readFileSync(join(roundDir, 'logs', 'exec-1.log'), 'utf8');
    expect(log.startsWith('$ node')).toBe(true);
    expect(log).toContain(join(roundDir, 'clone'));
    expect(log).not.toContain('container-nonce');
    expect(log.trimEnd().endsWith('exit 3')).toBe(true);
    expect(readDockerCalls(binDir)).toEqual([]);
  });

  it('numbers the logs of a host round after the ones before it', async () => {
    hostRound('host');
    await execInRound({ omcRoot, roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] });
    const second = await execInRound({ omcRoot, roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] });
    expect(second.logFile).toBe('exec-2.log');
  });

  it('times out a host command, records exit 124 and the timeout in its log', async () => {
    hostRound('host');
    const result = await execInRound({ omcRoot, roundDir, timeoutSec: 1, argv: ['node', '-e', 'setTimeout(() => {}, 60000)'] });
    expect(result.exitCode).toBe(124);
    expect(readFileSync(join(roundDir, 'logs', result.logFile), 'utf8')).toContain('timed out after 1s');
  });

  it('gives a host command only the allowlisted environment, without cloud, password or agent-socket variables', async () => {
    const leaked = ['AWS_SECRET_ACCESS_KEY', 'DB_PASSWORD', 'SSH_AUTH_SOCK', ...SECRET_NAMES];
    for (const name of leaked) process.env[name] = `${name.toLowerCase()}-value`;
    try {
      hostRound('host');
      const result = await execInRound({ omcRoot, roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.stdout.write(JSON.stringify(Object.keys(process.env)))'] });
      const keys: string[] = JSON.parse(readFileSync(join(roundDir, 'logs', result.logFile), 'utf8').split('\n')[1]);
      for (const name of leaked) expect(keys).not.toContain(name);
      expect(keys).toContain('PATH');
      expect(keys.every((name) => ['PATH', 'HOME', 'LANG', 'CI'].includes(name))).toBe(true);
    } finally {
      for (const name of leaked) delete process.env[name];
    }
  });

  it('kills the children of a timed-out host command along with it', async () => {
    hostRound('host');
    const ticks = join(root, 'ticks.txt');
    // The command starts a grandchild that appends to ticks.txt every 20 ms, then sleeps. The grandchild has no output pipe.
    const grandchild = `setInterval(() => require('fs').appendFileSync(${JSON.stringify(ticks)}, 'x'), 20)`;
    const command = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore' }); setInterval(() => {}, 1000)`;
    const result = await execInRound({ omcRoot, roundDir, timeoutSec: 1, argv: ['node', '-e', command] });
    expect(result.exitCode).toBe(124);
    const atLimit = readFileSync(ticks, 'utf8').length;
    expect(atLimit).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(readFileSync(ticks, 'utf8').length).toBe(atLimit);
  });

  it('refuses to run a boundary.json that a PR planted, when prepare recorded no consent', async () => {
    writeFileSync(join(roundDir, 'boundary.json'), JSON.stringify({ mode: 'host' }));
    await expect(execInRound({ omcRoot, roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] })).rejects.toThrow(/no consent from prepare/);
    expect(existsSync(join(roundDir, 'logs'))).toBe(false);
  });

  it('refuses to run a round whose boundary.json was changed after prepare', async () => {
    hostRound('host');
    writeFileSync(join(roundDir, 'boundary.json'), JSON.stringify({ mode: 'vm' }));
    await expect(execInRound({ omcRoot, roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] })).rejects.toThrow(/does not match the approval/);
    expect(existsSync(join(roundDir, 'logs'))).toBe(false);
  });

  it('refuses to run a round with the consent record of another round', async () => {
    hostRound('host');
    const approved = readFileSync(join(roundDir, 'boundary.json'), 'utf8');
    const other = join(root, 'pr7-verify-other');
    mkdirSync(join(other, 'clone'), { recursive: true });
    copyFileSync(consentPath(omcRoot, roundDir), consentPath(omcRoot, other));
    writeFileSync(join(other, 'boundary.json'), approved);
    await expect(execInRound({ omcRoot, roundDir: other, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] })).rejects.toThrow(/names another round/);
  });

  it('stop has nothing to remove for a host round and makes no docker call', () => {
    hostRound('host');
    stopRound(roundDir, omcRoot);
    expect(readDockerCalls(binDir)).toEqual([]);
  });
});
