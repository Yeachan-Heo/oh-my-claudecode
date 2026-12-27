/**
 * The verify-pr commands of the Java profile and `prepare --reason`, run through the command parser the way the CLI
 * runs them: argv in, exit code out. gh is the fake from fakes.ts; the docker double is the one java.test.ts uses. The
 * PR head is cloned from a local origin through a git URL rewrite, so no network is used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { verifyPrCommand } from '../../../cli/commands/verify-pr.js';
import { DEFAULT_MIRROR, JAVA_IMAGE } from '../java.js';
import { installFakeTools, makeOrigin, prependPath, prViewJson, setGhRules } from './fakes.js';

const PR_URL = 'https://github.com/octo/repo.git';
const REASON = 'PR code runs only in containers';

/** A docker double: logs argv; a copy out creates the destination; a Maven exec exits with FAKE_DOCKER_EXEC_EXIT. */
const JAVA_DOCKER_SCRIPT = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const dir = __dirname;
const args = process.argv.slice(2);
const input = args[0] === 'exec' && args.includes('-i') ? fs.readFileSync(0, 'utf8') : null;
fs.appendFileSync(path.join(dir, 'docker.log'), JSON.stringify({ bin: path.basename(process.argv[1]), args, input, envKeys: Object.keys(process.env).sort() }) + '\\n');
if (args[0] === 'cp' && !args[1].startsWith('/')) {
  fs.mkdirSync(args[2], { recursive: true });
  fs.writeFileSync(path.join(args[2], 'artifact.jar'), 'jar');
  process.exit(0);
}
if (args[0] === 'info') {
  if (process.env.FAKE_DOCKER_INFO === undefined) process.exit(1);
  process.stdout.write(process.env.FAKE_DOCKER_INFO + '\\n');
  process.exit(0);
}
if (args[0] === 'exec') process.exit(args.includes('mvn') ? Number(process.env.FAKE_DOCKER_EXEC_EXIT || 0) : 0);
process.stdout.write('fake-container-id\\n');
process.exit(0);
`;

/** The command's exit: the guarded commands call process.exit, which the tests turn into this error. */
class ExitCode extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

const ENV_KEYS = ['HOME', 'OMC_STATE_DIR', 'OMC_ENABLE_VERIFY_PR', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'];

let root: string;
let javaBin: string;
let roundDir: string;
let contextOut: string;
let restoreGh: () => void;
let restoreJava: () => void;
const saved: Record<string, string | undefined> = {};

/** Runs one verify-pr command line and returns its exit code; an error that is not an exit propagates. */
async function runCli(args: string[]): Promise<number> {
  const program = new Command();
  verifyPrCommand(program);
  const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new ExitCode(code ?? 0);
  }) as never);
  try {
    await program.parseAsync(['node', 'omc', 'verify-pr', ...args], { from: 'node' });
  } catch (error) {
    if (error instanceof ExitCode) return error.code;
    throw error;
  } finally {
    exit.mockRestore();
  }
  throw new Error('verify-pr returned without an exit');
}

function dockerCalls(): Array<{ args: string[] }> {
  const file = join(javaBin, 'docker.log');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { args: string[] });
}

const seedHead = (image: string = JAVA_IMAGE) =>
  runCli(['java', 'seed', roundDir, '--context', contextOut, '--arm', 'head', '--image', image, '--mirror', DEFAULT_MIRROR]);

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'verify-java-cli-'));
  const home = join(root, 'home');
  const ghBin = join(root, 'gh-bin');
  javaBin = join(root, 'java-bin');
  installFakeTools(ghBin, home);
  mkdirSync(javaBin, { recursive: true });
  writeFileSync(join(javaBin, 'docker'), JAVA_DOCKER_SCRIPT);
  chmodSync(join(javaBin, 'docker'), 0o755);
  const origin = makeOrigin(root);
  setGhRules(ghBin, [
    { match: 'pr view', stdout: prViewJson(origin) },
    { match: 'issues/7/comments', stdout: '11\n' },
    { match: 'pr comment', stdout: '' },
  ]);
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  process.env.HOME = home;
  process.env.OMC_STATE_DIR = join(root, 'state');
  process.env.OMC_ENABLE_VERIFY_PR = '1';
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = `url.${origin.url}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_0 = PR_URL;
  restoreGh = prependPath(ghBin);
  restoreJava = prependPath(javaBin);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

  contextOut = join(root, 'context.json');
  expect(
    await runCli(['prepare', '7', '--repo', 'octo/repo', '--execution', 'waived', '--reason', REASON, '--context-out', contextOut]),
  ).toBe(0);
  const line = log.mock.calls.map((call) => String(call[0])).find((text) => text.startsWith('round: '));
  roundDir = (line ?? '').slice('round: '.length);
});

afterEach(() => {
  restoreJava();
  restoreGh();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('verify-pr java commands through the command parser', () => {
  it('prepare --reason writes a waived context with that reason', () => {
    const context = JSON.parse(readFileSync(contextOut, 'utf8')) as { executionApproval: { mode: string; reason: string } };

    expect(context.executionApproval.mode).toBe('waived');
    expect(context.executionApproval.reason).toBe(REASON);
    expect(roundDir).not.toBe('');
  });

  it('prepare waived without --reason is refused before a round is written', async () => {
    const other = join(root, 'other.json');

    await expect(
      runCli(['prepare', '7', '--repo', 'octo/repo', '--execution', 'waived', '--context-out', other]),
    ).rejects.toThrow('waived execution needs --reason');
    expect(existsSync(other)).toBe(false);
  });

  it('seed exits 2 for an image that is not pinned by digest, before any container call', async () => {
    expect(await seedHead('maven:3.9.11-eclipse-temurin-21')).toBe(2);
    expect(dockerCalls()).toEqual([]);
  });

  it('seed exits 4 while a host-seeded legacy directory is present', async () => {
    mkdirSync(join(roundDir, 'm2repo-head'));

    expect(await seedHead()).toBe(4);
  });

  it('seed with the pinned image exits 0 and writes the arm marker', async () => {
    expect(await seedHead()).toBe(0);

    expect(existsSync(join(roundDir, 'm2repo-sbx-head', 'seed.json'))).toBe(true);
  });

  it('battery passes the Maven goals after -- and makes the --row copy writable', async () => {
    expect(await seedHead()).toBe(0);

    expect(
      await runCli(['java', 'battery', roundDir, '--context', contextOut, '--arm', 'head', '--row', 'dep', '--', 'test', '-q']),
    ).toBe(0);
    const creates = dockerCalls().filter((call) => call.args[0] === 'create');
    expect(creates[creates.length - 1].args).toContain(`${join(roundDir, 'm2repo-row-dep-head')}:/m2:rw`);
    const battery = creates[creates.length - 1].args;
    expect(battery[battery.indexOf('--user') + 1]).toBe(`${process.getuid?.()}:${process.getgid?.()}`);
    const execs = dockerCalls().filter((call) => call.args[0] === 'exec');
    expect(execs[execs.length - 1].args.slice(-2)).toEqual(['test', '-q']);
  });
});
