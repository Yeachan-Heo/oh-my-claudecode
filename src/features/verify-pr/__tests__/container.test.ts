import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { execInRound, stopRound, scanArtifacts, startContainer } from '../container.js';
import { secretFindings } from '../publish.js';
import { consentPath, prepareRound, type PrepareContext } from '../prepare.js';
import { installFakeTools, makeOrigin, prependPath, prViewJson, readDockerCalls, setGhRules, type GitOrigin } from './fakes.js';

let root: string;
let binDir: string;
let containerHome: string;
let roundDir: string;
let omcRoot: string;
let savedOmcHome: string | undefined;
let origin: GitOrigin;
let restorePath: () => void;
const SECRET_NAMES = ['ANTHROPIC_API_KEY', 'GH_TOKEN', 'GITHUB_TOKEN'];
const savedSecrets: Record<string, string | undefined> = {};

beforeEach(() => {
  root = mkdtempSync(join(homedir(), 'verify-container-'));
  // Consent lives in the global OMC state directory, so the test points it under its own root.
  savedOmcHome = process.env.OMC_HOME;
  process.env.OMC_HOME = join(root, 'omc-home');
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
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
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
    const args = runArgs();
    expect(args).toContain('-d');
    expect(args.indexOf('-d')).toBeLessThan(args.indexOf('node:22-bookworm'));
  });

  it('mounts only the PR clone, read-write, and nothing else', () => {
    startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    const args = runArgs();
    const clone = join(roundDir, 'clone');
    const mounts = args.flatMap((arg, index) => (args[index - 1] === '-v' ? [arg] : []));
    expect(mounts).toEqual([`${clone}:${clone}:rw`]);
    expect(args[args.indexOf('-w') + 1]).toBe(clone);
  });

  it('mounts the clone at a container path on a Windows host and runs commands there', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
      const args = runArgs();
      expect(args).toContain(`${join(roundDir, 'clone')}:/workspace:rw`);
      expect(args[args.indexOf('-w') + 1]).toBe('/workspace');
      await execInRound({ roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] });
      expect(readDockerCalls(binDir).at(-1)?.args.slice(0, 3)).toEqual(['exec', '-w', '/workspace']);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('forwards only the allowlisted environment into the container, and not the host PATH', () => {
    startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    const args = runArgs();
    const forwarded = args.flatMap((arg, index) => (args[index - 1] === '-e' ? [arg] : []));
    expect(forwarded).toEqual(['HOME=/tmp/home', 'LANG', 'CI=1']);
    expect(args.some((arg) => arg === 'PATH' || arg.startsWith('PATH='))).toBe(false);
  });

  it('adds --http-proxy=false to a podman run only, so the host proxy does not reach the container', () => {
    startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    expect(runArgs()).not.toContain('--http-proxy=false');
    rmSync(join(binDir, 'docker.log'), { force: true });
    startContainer({ context: context(), runtime: 'podman', uid: 1000, gid: 1000 });
    expect(runArgs()).toContain('--http-proxy=false');
  });

  it('maps the caller uid with keep-id in a podman container', () => {
    startContainer({ context: context(), runtime: 'podman', uid: 1000, gid: 1000 });
    expect(runArgs()).toContain('--userns=keep-id');
  });

  it('does not ask podman to keep the uid of a root caller', () => {
    startContainer({ context: context(), runtime: 'podman', uid: 0, gid: 0 });
    expect(runArgs()).not.toContain('--userns=keep-id');
  });

  it('removes the container and reports a run that does not return in time', () => {
    expect(() => startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000, image: 'omc-test/stuck-pull', runTimeoutMs: 5000 }))
      .toThrow(/did not finish within 5s.*docker pull omc-test\/stuck-pull/);
    expect(readDockerCalls(binDir).map((call) => call.args.slice(0, 2))).toContainEqual(['rm', '-f']);
    expect(existsSync(join(roundDir, 'boundary-gate.json'))).toBe(false);
  }, 20_000);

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
    const result = await execInRound({ roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(1)'] });
    expect(result.exitCode).toBe(1);
    const nonce = readFileSync(join(containerHome, '.omc-verify-nonce'), 'utf8').trim();
    const log = readFileSync(join(roundDir, 'logs', result.logFile), 'utf8');
    expect(log).toContain(`container-nonce: ${nonce}`);
  });

  it('refuses to exec when the nonce in the container was replaced', async () => {
    startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    writeFileSync(join(containerHome, '.omc-verify-nonce'), 'f'.repeat(64));
    await expect(execInRound({ roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] })).rejects.toThrow(/nonce/);
  });

  it('refuses a gate whose runtime is not docker or podman, before any docker exec', async () => {
    startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    const gate = JSON.parse(readFileSync(join(roundDir, 'boundary-gate.json'), 'utf8'));
    writeFileSync(join(roundDir, 'boundary-gate.json'), JSON.stringify({ ...gate, runtime: 'sh' }));
    const before = readDockerCalls(binDir).length;
    await expect(execInRound({ roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] })).rejects.toThrow(/docker or podman/);
    expect(readDockerCalls(binDir)).toHaveLength(before);
  });

  it('reports a secret in logs/ as a warning only, and a secret anywhere else refuses', () => {
    mkdirSync(join(roundDir, 'logs'), { recursive: true });
    writeFileSync(join(roundDir, 'logs', 'exec-1.log'), 'token sk-ant-abcdef1234567890XYZ leaked\n');
    writeFileSync(join(roundDir, 'report.md'), 'clean\n');
    expect(secretFindings(scanArtifacts(roundDir, context()))).toEqual({ refusing: [], warnings: [join('logs', 'exec-1.log')] });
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

  // A PNG as bytes: the signature, then (type, data) chunks with zero CRCs, which the scan does not read.
  const pngBytes = (chunks: Array<[string, string]>, after = ''): string => {
    const encoded = chunks.map(([type, data]) => {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(data.length);
      return `${length.toString('latin1')}${type}${data}\0\0\0\0`;
    });
    return `\x89PNG\r\n\x1a\n${encoded.join('')}${after}`;
  };
  const writePng = (bytes: string): void => {
    mkdirSync(join(roundDir, 'evidence'), { recursive: true });
    writeFileSync(join(roundDir, 'evidence', 'shot.png'), bytes, 'latin1');
  };
  const ihdr: [string, string] = ['IHDR', '\0'.repeat(13)];
  const shot = join('evidence', 'shot.png');

  it('passes a PNG whose only secret-like text is in compressed IDAT data', () => {
    writePng(pngBytes([ihdr, ['IDAT', 'x//a:b@y'], ['IEND', '']]));
    expect(scanArtifacts(roundDir, context())).toEqual([]);
  });

  it('flags a token in a text chunk of a PNG', () => {
    writePng(pngBytes([ihdr, ['tEXt', 'Comment\0sk-ant-abcdef1234567890XYZ'], ['IDAT', 'x'], ['IEND', '']]));
    expect(scanArtifacts(roundDir, context())).toEqual([shot]);
  });

  it('flags a token appended after IEND', () => {
    writePng(pngBytes([ihdr, ['IDAT', 'x'], ['IEND', '']], 'sk-ant-abcdef1234567890XYZ'));
    expect(scanArtifacts(roundDir, context())).toEqual([shot]);
  });

  it('searches the whole file when a chunk length runs past the end', () => {
    writePng('\x89PNG\r\n\x1a\n\0\0\x01\0IDATx sk-ant-abcdef1234567890XYZ');
    expect(scanArtifacts(roundDir, context())).toEqual([shot]);
  });

  it('searches the whole file when the PNG has no IEND', () => {
    writePng(pngBytes([ihdr, ['IDAT', 'x sk-ant-abcdef1234567890XYZ']]));
    expect(scanArtifacts(roundDir, context())).toEqual([shot]);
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
    const result = await execInRound({ roundDir, timeoutSec: 1, argv: ['node', '-e', 'setTimeout(() => {}, 60000)'] });
    expect(result.exitCode).toBe(124);
    const log = readFileSync(join(roundDir, 'logs', result.logFile), 'utf8');
    expect(log).toContain('timed out after 1s');
  });

  it('stops a timed-out command itself, so it writes nothing after its limit', async () => {
    startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    const late = join(root, 'late.txt');
    const result = await execInRound({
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
    await execInRound({ roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] });
    const last = readDockerCalls(binDir).at(-1);
    expect(last?.args).toEqual(['exec', '-w', join(roundDir, 'clone'), gate.name, 'timeout', '-k', '5', '30', 'node', '-e', 'process.exit(0)']);
  });

  it('removes the container by its gate name on stop', () => {
    const gate = startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    stopRound(roundDir);
    expect(readDockerCalls(binDir).at(-1)?.args).toEqual(['rm', '-f', gate.name]);
  });

  it('removes the container when boundary.json is rewritten to waived while the gate exists', () => {
    const gate = startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    writeFileSync(join(roundDir, 'boundary.json'), JSON.stringify({ ...context().executionApproval, mode: 'waived' }));
    stopRound(roundDir);
    expect(readDockerCalls(binDir).at(-1)?.args).toEqual(['rm', '-f', gate.name]);
  });

  it('removes the container when boundary.json is rewritten to host while the gate exists', () => {
    const gate = startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    writeFileSync(join(roundDir, 'boundary.json'), JSON.stringify({ mode: 'host' }));
    stopRound(roundDir);
    expect(readDockerCalls(binDir).at(-1)?.args).toEqual(['rm', '-f', gate.name]);
  });

  it('removes the container when boundary.json is unreadable JSON while the gate exists', () => {
    const gate = startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    writeFileSync(join(roundDir, 'boundary.json'), '{"mode":');
    stopRound(roundDir);
    expect(readDockerCalls(binDir).at(-1)?.args).toEqual(['rm', '-f', gate.name]);
  });

  it('refuses to stop a container round that has no gate', () => {
    expect(() => stopRound(roundDir)).toThrow(/run start first/);
    expect(readDockerCalls(binDir)).toEqual([]);
  });
});

describe('verify-pr waived rounds', () => {
  it('stops a waived round without error and makes no docker call', () => {
    setGhRules(binDir, [
      { match: 'pr view', stdout: prViewJson(origin) },
      { match: 'issues/7/comments', stdout: '11\n' },
    ]);
    const result = prepareRound({
      pr: 7,
      repo: 'octo/repo',
      execution: 'waived',
      reason: 'the PR code runs on a separate machine',
      contextOut: join(root, 'context-waived.json'),
      cloneUrl: origin.url,
      omcRoot,
      cacheRoot: join(root, 'cache'),
    });
    expect(JSON.parse(readFileSync(join(result.roundDir, 'boundary.json'), 'utf8')).mode).toBe('waived');
    expect(existsSync(join(result.roundDir, 'boundary-gate.json'))).toBe(false);
    expect(() => stopRound(result.roundDir)).not.toThrow();
    expect(readDockerCalls(binDir)).toEqual([]);
  });
});

describe('verify-pr host and vm rounds', () => {
  /** Prepares a real round with --trust-pr-head, which writes the consent record and boundary.json, and makes it the round. */
  function hostRound(mode: 'host' | 'vm' | 'microvm'): PrepareContext {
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
    const result = await execInRound({ roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.stdout.write(process.cwd()); process.exit(3)'] });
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
    await execInRound({ roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] });
    const second = await execInRound({ roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] });
    expect(second.logFile).toBe('exec-2.log');
  });

  it('times out a host command, records exit 124 and the timeout in its log', async () => {
    hostRound('host');
    const result = await execInRound({ roundDir, timeoutSec: 1, argv: ['node', '-e', 'setTimeout(() => {}, 60000)'] });
    expect(result.exitCode).toBe(124);
    expect(readFileSync(join(roundDir, 'logs', result.logFile), 'utf8')).toContain('timed out after 1s');
  });

  it('gives a host command only the allowlisted environment, without cloud, password or agent-socket variables', async () => {
    const leaked = ['AWS_SECRET_ACCESS_KEY', 'DB_PASSWORD', 'SSH_AUTH_SOCK', ...SECRET_NAMES];
    for (const name of leaked) process.env[name] = `${name.toLowerCase()}-value`;
    try {
      hostRound('host');
      const result = await execInRound({ roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.stdout.write(JSON.stringify([Object.keys(process.env), process.env.HOME]))'] });
      const [keys, home]: [string[], string] = JSON.parse(readFileSync(join(roundDir, 'logs', result.logFile), 'utf8').split('\n')[1]);
      expect(home).toBe(join(roundDir, 'home'));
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
    const result = await execInRound({ roundDir, timeoutSec: 1, argv: ['node', '-e', command] });
    expect(result.exitCode).toBe(124);
    const atLimit = readFileSync(ticks, 'utf8').length;
    expect(atLimit).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(readFileSync(ticks, 'utf8').length).toBe(atLimit);
  });

  it('refuses to run a boundary.json that a PR planted, when prepare recorded no consent', async () => {
    writeFileSync(join(roundDir, 'boundary.json'), JSON.stringify({ mode: 'host' }));
    await expect(execInRound({ roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] })).rejects.toThrow(/no consent from prepare/);
    expect(existsSync(join(roundDir, 'logs'))).toBe(false);
  });

  it('refuses to run a round whose boundary.json was changed after prepare', async () => {
    hostRound('host');
    writeFileSync(join(roundDir, 'boundary.json'), JSON.stringify({ mode: 'vm' }));
    await expect(execInRound({ roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] })).rejects.toThrow(/does not match the approval/);
    expect(existsSync(join(roundDir, 'logs'))).toBe(false);
  });

  it('refuses to run a round with the consent record of another round', async () => {
    hostRound('host');
    const approved = readFileSync(join(roundDir, 'boundary.json'), 'utf8');
    const other = join(root, 'pr7-verify-other');
    mkdirSync(join(other, 'clone'), { recursive: true });
    copyFileSync(consentPath(roundDir), consentPath(other));
    writeFileSync(join(other, 'boundary.json'), approved);
    await expect(execInRound({ roundDir: other, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] })).rejects.toThrow(/names another round/);
  });

  it('refuses a host round whose consent record sits in the PR tree: consent is read only from the user state directory', async () => {
    hostRound('host');
    const record = consentPath(roundDir);
    // The copy a PR could plant under the OMC state directory of the repository it runs in, then the real record is gone.
    const planted = join(omcRoot, 'state', 'verify-pr-consent', basename(record));
    mkdirSync(dirname(planted), { recursive: true });
    copyFileSync(record, planted);
    rmSync(record);
    await expect(execInRound({ roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] })).rejects.toThrow(/no consent from prepare/);
    expect(existsSync(join(roundDir, 'logs'))).toBe(false);
  });

  it('names a host round by the real path of its directory, so a symlink to it finds the same consent', async () => {
    hostRound('host');
    const alias = join(root, 'alias');
    symlinkSync(roundDir, alias);
    const result = await execInRound({ roundDir: alias, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] });
    expect(result.exitCode).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('ends a timed-out host command when a grandchild in its own session holds the output pipes', async () => {
    hostRound('host');
    // `setsid` moves the grandchild out of the command's group, so the group kill does not reach it; it holds the pipes for 6 s.
    const started = Date.now();
    const result = await execInRound({ roundDir, timeoutSec: 1, argv: ['sh', '-c', 'setsid sleep 6 & sleep 60'] });
    expect(result.exitCode).toBe(124);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it.skipIf(process.platform === 'win32')('stops a host command and its group when omc is interrupted, and removes its signal handlers after', async () => {
    hostRound('host');
    const marker = join(root, 'late.txt');
    const before = new Set(process.listeners('SIGTERM'));
    // A subshell in the command's group writes the marker after 1 s; the group kill must stop it first.
    const pending = execInRound({ roundDir, timeoutSec: 60, argv: ['sh', '-c', `(sleep 1; echo late > "${marker}") & sleep 60`] });
    // The handler omc added is the listener that was not there before. It is called directly, so no other listener runs.
    const handler = process.listeners('SIGTERM').find((listener) => !before.has(listener)) as ((signal: NodeJS.Signals) => void) | undefined;
    expect(handler).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 300));
    handler?.('SIGTERM');
    const result = await pending;
    expect(result.exitCode).toBe(125);
    expect(readFileSync(join(roundDir, 'logs', result.logFile), 'utf8')).toContain('runtime error: interrupted by SIGTERM');
    expect(process.listeners('SIGTERM').filter((listener) => !before.has(listener))).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(existsSync(marker)).toBe(false);
  });

  it('stop has nothing to remove for a host round and makes no docker call', () => {
    hostRound('host');
    stopRound(roundDir);
    expect(readDockerCalls(binDir)).toEqual([]);
  });

  it('refuses an ordinary exec in a microvm round, which runs its commands only through --execution microvm', async () => {
    hostRound('microvm');
    await expect(execInRound({ roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] })).rejects.toThrow(/exec them with --execution microvm/);
    expect(existsSync(join(roundDir, 'logs'))).toBe(false);
    expect(readDockerCalls(binDir)).toEqual([]);
  });

  it('stop has nothing to remove for a microvm round and makes no docker call', () => {
    hostRound('microvm');
    stopRound(roundDir);
    expect(readDockerCalls(binDir)).toEqual([]);
  });
});
