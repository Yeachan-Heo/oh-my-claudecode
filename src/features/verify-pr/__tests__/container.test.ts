import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { execInContainer, scanArtifacts, startContainer } from '../container.js';
import type { PrepareContext } from '../prepare.js';
import { installFakeTools, prependPath, readDockerCalls } from './fakes.js';

let root: string;
let binDir: string;
let containerHome: string;
let roundDir: string;
let restorePath: () => void;
const SECRET_NAMES = ['ANTHROPIC_API_KEY', 'GH_TOKEN', 'GITHUB_TOKEN'];
const savedSecrets: Record<string, string | undefined> = {};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'verify-container-'));
  binDir = join(root, 'bin');
  containerHome = join(root, 'container-home');
  mkdirSync(containerHome, { recursive: true });
  installFakeTools(binDir, containerHome);
  restorePath = prependPath(binDir);
  roundDir = join(root, 'pr7-verify-20261218-000000');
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
    productionCommits: null,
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
    expect(args).toContain('-d');
    expect(args).not.toContain('--http-proxy=false');
    expect(args.slice(-2)).toEqual(['sleep', 'infinity']);
    expect(args).not.toContain('--privileged');
    expect(args.some((arg) => arg.includes('docker.sock'))).toBe(false);
    for (const name of SECRET_NAMES) {
      expect(args).not.toContain(name);
      expect(args.some((arg) => arg.startsWith(`${name}=`))).toBe(false);
    }
  });

  it('forwards only the allowlisted environment into the container', () => {
    startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    const args = runArgs();
    expect(args).toContain('CI=1');
    expect(args).toContain('HOME=/tmp/home');
    expect(args.filter((arg) => arg === '-e')).toHaveLength(4);
  });

  it('keeps the host proxy variables out of a podman container and maps the caller uid', () => {
    startContainer({ context: context(), runtime: 'podman', uid: 1000, gid: 1000 });
    const args = runArgs();
    expect(args).toContain('-d');
    expect(args).toContain('--http-proxy=false');
    expect(args).toContain('--userns=keep-id');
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

  it('runs a command in the container, records its exit code and the nonce line in the log', () => {
    startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    const result = execInContainer({ roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(1)'] });
    expect(result.exitCode).toBe(1);
    const nonce = readFileSync(join(containerHome, '.omc-verify-nonce'), 'utf8').trim();
    const log = readFileSync(join(roundDir, 'logs', result.logFile), 'utf8');
    expect(log).toContain(`container-nonce: ${nonce}`);
  });

  it('refuses to exec when the nonce in the container was replaced', () => {
    startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    writeFileSync(join(containerHome, '.omc-verify-nonce'), 'f'.repeat(64));
    expect(() => execInContainer({ roundDir, timeoutSec: 30, argv: ['node', '-e', 'process.exit(0)'] })).toThrow(/nonce/);
  });

  it('flags an artifact that carries a secret-like token and names the file', () => {
    writeFileSync(join(roundDir, 'report.md'), 'token sk-ant-abcdef1234567890XYZ leaked\n');
    expect(scanArtifacts(roundDir)).toEqual(['report.md']);
  });

  it('passes clean artifacts', () => {
    writeFileSync(join(roundDir, 'report.md'), 'no secrets here\n');
    expect(scanArtifacts(roundDir)).toEqual([]);
  });

  it('flags a container-nonce line whose value is not the gate nonce', () => {
    writeFileSync(join(roundDir, 'boundary-gate.json'), JSON.stringify({ nonceSha256: 'a'.repeat(64) }));
    writeFileSync(join(roundDir, 'report.md'), 'container-nonce: sk-ant-abcdef1234567890XYZ\n');
    expect(scanArtifacts(roundDir)).toEqual(['report.md']);
  });

  it('scans the string values of assertions.json and not its keys', () => {
    writeFileSync(join(roundDir, 'assertions.json'), JSON.stringify({ pass: 1, fail: 0, total: 1, failures: [], note: 'token sk-ant-abcdef1234567890XYZ' }));
    expect(scanArtifacts(roundDir)).toEqual(['assertions.json']);
  });

  it('times a command out inside the container and records exit 124', () => {
    startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    const result = execInContainer({ roundDir, timeoutSec: 1, argv: ['node', '-e', 'setTimeout(() => {}, 60000)'] });
    expect(result.exitCode).toBe(124);
    const log = readFileSync(join(roundDir, 'logs', result.logFile), 'utf8');
    expect(log).toContain('timed out after 1s');
  });

  it('stops a timed-out command itself, so it writes nothing after its limit', () => {
    startContainer({ context: context(), runtime: 'docker', uid: 1000, gid: 1000 });
    const late = join(root, 'late.txt');
    const result = execInContainer({
      roundDir,
      timeoutSec: 1,
      argv: ['node', '-e', `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(late)}, 'late'), 2000)`],
    });
    expect(result.exitCode).toBe(124);
    // Long enough for a command that survived its limit to reach its write.
    execFileSync('sleep', ['3']);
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
});
