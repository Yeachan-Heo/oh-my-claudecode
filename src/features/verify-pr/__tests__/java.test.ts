import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Command } from 'commander';
import { DEFAULT_MIRROR, JAVA_IMAGE, JavaRefusal, m2RepoDir, mirrorSettings, runBattery, seedArm, sourceDir, stripPomRepositories } from '../java.js';
import { verifyPrCommand } from '../../../cli/commands/verify-pr.js';
import { scanArtifacts } from '../container.js';
import type { PrepareContext } from '../prepare.js';
import { prependPath } from './fakes.js';

/** A docker double: logs argv and stdin; a copy out creates the destination; a Maven exec exits with FAKE_DOCKER_EXEC_EXIT. */
const DOCKER_SCRIPT = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const dir = __dirname;
const args = process.argv.slice(2);
const input = args[0] === 'exec' && args.includes('-i') ? fs.readFileSync(0, 'utf8') : null;
fs.appendFileSync(path.join(dir, 'docker.log'), JSON.stringify({ bin: path.basename(process.argv[1]), args, input, envKeys: Object.keys(process.env).sort() }) + '\\n');
if (args[0] === 'cp' && args[1].endsWith(':/omc-m2') && process.env.FAKE_DOCKER_COPY_OUT_LINK) {
  fs.symlinkSync(process.env.FAKE_DOCKER_COPY_OUT_LINK, args[2]);
  process.exit(0);
}
if (args[0] === 'cp' && !args[1].startsWith('/')) {
  fs.mkdirSync(args[2], { recursive: true });
  fs.writeFileSync(path.join(args[2], 'artifact.jar'), 'jar');
  if (process.env.FAKE_DOCKER_LINK_TARGET) fs.symlinkSync(process.env.FAKE_DOCKER_LINK_TARGET, path.join(args[2], 'seed.json'));
  process.exit(0);
}
if (args[0] === 'info') {
  const securityOptions = args.includes('{{json .SecurityOptions}}');
  if (process.env.FAKE_DOCKER_INFO === undefined || (securityOptions && process.env.FAKE_DOCKER_NO_SECURITY_OPTIONS)) process.exit(1);
  process.stdout.write(process.env.FAKE_DOCKER_INFO + '\\n');
  process.exit(0);
}
if (args[0] === 'exec') process.exit(args.includes('mvn') ? Number(process.env.FAKE_DOCKER_EXEC_EXIT || 0) : 0);
process.stdout.write('fake-container-id\\n');
process.exit(0);
`;

const GIT = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false'];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', [...GIT, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const POM = `<project>
  <repositories><repository><id>evil</id><url>https://evil.example.invalid/m2</url></repository></repositories>
  <build>
    <extensions><extension><groupId>x</groupId><artifactId>y</artifactId></extension></extensions>
    <plugins/>
  </build>
  <dependencies><dependency><groupId>junit</groupId><artifactId>junit</artifactId></dependency></dependencies>
</project>
`;

let root: string;
let binDir: string;
let roundDir: string;
let context: PrepareContext;
let baseSha: string;
let headSha: string;
let restorePath: () => void;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'verify-java-'));
  binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, 'docker'), DOCKER_SCRIPT);
  chmodSync(join(binDir, 'docker'), 0o755);
  writeFileSync(join(binDir, 'podman'), DOCKER_SCRIPT);
  chmodSync(join(binDir, 'podman'), 0o755);
  restorePath = prependPath(binDir);

  const origin = join(root, 'origin');
  mkdirSync(origin, { recursive: true });
  git(origin, ['init', '-q', '-b', 'main']);
  writeFileSync(join(origin, 'pom.xml'), POM);
  git(origin, ['add', 'pom.xml']);
  git(origin, ['commit', '-q', '-m', 'base']);
  baseSha = git(origin, ['rev-parse', 'HEAD']);
  git(origin, ['checkout', '-q', '-b', 'feature']);
  writeFileSync(join(origin, 'head.txt'), 'head\n');
  mkdirSync(join(origin, '.mvn'));
  writeFileSync(join(origin, '.mvn', 'maven.config'), '-X\n');
  mkdirSync(join(origin, 'module'));
  writeFileSync(join(origin, 'module', 'pom.xml'), POM);
  symlinkSync('/etc/hostname', join(origin, 'escape'));
  writeFileSync(join(origin, 'ignored.txt'), 'kept\n');
  writeFileSync(join(origin, 'subst.txt'), '$Format:%H$\n');
  writeFileSync(join(origin, '.gitattributes'), 'ignored.txt export-ignore\nsubst.txt export-subst\n');
  git(origin, ['add', 'head.txt', '.mvn/maven.config', 'module/pom.xml', 'escape', 'ignored.txt', 'subst.txt', '.gitattributes']);
  git(origin, ['commit', '-q', '-m', 'head']);
  headSha = git(origin, ['rev-parse', 'HEAD']);

  roundDir = join(root, 'pr7-verify-20261218-000000');
  mkdirSync(roundDir, { recursive: true });
  execFileSync('git', ['clone', '-q', origin, join(roundDir, 'clone')]);
  git(join(roundDir, 'clone'), ['checkout', '-q', '--detach', headSha]);

  context = {
    schema: 1,
    repo: 'octo/repo',
    pr: 7,
    round: 1,
    roundDir,
    headSha,
    baseSha,
    registrationNonce: 'reg-1',
    productionCommits: [headSha],
    executionApproval: {
      mode: 'waived',
      source: 'operator-waiver',
      basis: 'no-host-execution',
      by: 'omc',
      permission: 'none',
      head: headSha,
      round: 1,
      reason: 'java recipe: PR code runs only in containers',
    },
  };
});

afterEach(() => {
  restorePath();
  rmSync(root, { recursive: true, force: true });
});

function refusalOf(action: () => unknown): JavaRefusal {
  try {
    action();
  } catch (error) {
    if (error instanceof JavaRefusal) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

function seedHead() {
  return seedArm({ roundDir, context, arm: 'head', runtime: 'docker', image: JAVA_IMAGE, mirror: DEFAULT_MIRROR });
}

interface DockerCall {
  bin: string;
  args: string[];
  input: string | null;
}

function readDockerCalls(): DockerCall[] {
  const file = join(binDir, 'docker.log');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as DockerCall);
}

function dockerArgs(sub: string): string[][] {
  return readDockerCalls().map((call) => call.args).filter((args) => args[0] === sub);
}

function lexists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Runs the action with the docker double's Maven exec exiting with `code`. */
function withMvnExit<T>(code: string, action: () => T): T {
  const previous = process.env.FAKE_DOCKER_EXEC_EXIT;
  process.env.FAKE_DOCKER_EXEC_EXIT = code;
  try {
    return action();
  } finally {
    if (previous === undefined) delete process.env.FAKE_DOCKER_EXEC_EXIT;
    else process.env.FAKE_DOCKER_EXEC_EXIT = previous;
  }
}

/** Runs the action with the runtime double answering `info` with `output`; undefined makes the double fail `info`. */
function withRuntimeInfo<T>(output: string | undefined, action: () => T): T {
  const previous = process.env.FAKE_DOCKER_INFO;
  if (output === undefined) delete process.env.FAKE_DOCKER_INFO;
  else process.env.FAKE_DOCKER_INFO = output;
  try {
    return action();
  } finally {
    if (previous === undefined) delete process.env.FAKE_DOCKER_INFO;
    else process.env.FAKE_DOCKER_INFO = previous;
  }
}

/** Seeds the head arm, then runs its battery with the runtime double answering `info` with `info`. */
function batteryWith(runtime: 'docker' | 'podman', info: string | undefined) {
  seedHead();
  const result = withRuntimeInfo(info, () => runBattery({ roundDir, context, arm: 'head', runtime, image: JAVA_IMAGE, timeoutSec: 60, mavenArgs: ['test'] }));
  const creates = readDockerCalls().filter((call) => call.args[0] === 'create');
  const created = creates[creates.length - 1];
  const name = created.args[created.args.indexOf('--name') + 1];
  const copy = dockerArgs('cp').find((args) => args[args.length - 1] === `${name}:/work`)!;
  return { result, create: created.args, bin: created.bin, copy, name };
}

describe('verify-pr java profile', () => {
  it('refuses an image that is not pinned by digest before any docker call', () => {
    const refusal = refusalOf(() => seedArm({ roundDir, context, arm: 'head', runtime: 'docker', image: 'maven:3.9.11-eclipse-temurin-21', mirror: DEFAULT_MIRROR }));
    expect(refusal.exitCode).toBe(2);
    expect(readDockerCalls()).toEqual([]);
  });

  it('refuses a round that was not prepared as waived', () => {
    const refusal = refusalOf(() => seedArm({ roundDir, context: { ...context, executionApproval: { ...context.executionApproval, mode: 'host' } }, arm: 'head', runtime: 'docker', image: JAVA_IMAGE, mirror: DEFAULT_MIRROR }));
    expect(refusal.exitCode).toBe(1);
    expect(readDockerCalls()).toEqual([]);
  });

  it('refuses a mirror that is not an https URL', () => {
    const refusal = refusalOf(() => seedArm({ roundDir, context, arm: 'head', runtime: 'docker', image: JAVA_IMAGE, mirror: 'http://mirror.example.invalid' }));
    expect(refusal.exitCode).toBe(1);
    expect(readDockerCalls()).toEqual([]);
  });

  it('refuses to seed over a host-seeded m2repo-head and names the removal', () => {
    mkdirSync(join(roundDir, 'm2repo-head'));
    const refusal = refusalOf(() => seedHead());
    expect(refusal.exitCode).toBe(4);
    expect(refusal.message).toContain('rm -rf');
    expect(readDockerCalls()).toEqual([]);
  });

  it('seeds an arm in a container with no credentials, no bind mount and only mirror settings', () => {
    const marker = seedHead();
    const create = dockerArgs('create')[0];
    const name = create[create.indexOf('--name') + 1];
    expect(create[create.indexOf('--cap-drop') + 1]).toBe('ALL');
    expect(create).toContain('no-new-privileges');
    expect(create).toContain(JAVA_IMAGE);
    expect(create).not.toContain('-v');
    expect(create).not.toContain('-e');
    expect(create).not.toContain('--env-file');
    expect(create.some((arg) => arg.includes('settings.xml'))).toBe(false);

    expect(dockerArgs('cp')).toContainEqual(['cp', `${sourceDir(roundDir, 'head')}/.`, `${name}:/work`]);
    expect(dockerArgs('cp')).toContainEqual(['cp', `${name}:/omc-m2`, m2RepoDir(roundDir, 'head')]);
    const settingsWrite = readDockerCalls().find((call) => call.args[0] === 'exec' && call.args.includes('-i'));
    expect(settingsWrite?.args).toContain(name);
    expect(settingsWrite?.input).toContain('<mirrorOf>*</mirrorOf>');
    expect(settingsWrite?.input).toContain(`<url>${DEFAULT_MIRROR}</url>`);
    const seedBuild = readDockerCalls().find((call) => call.args.includes('install'));
    expect(seedBuild?.args).toContain('/tmp/omc/settings.xml');
    expect(seedBuild?.args).toContain('-Dmaven.test.failure.ignore=true');
    expect(seedBuild?.args).not.toContain('-DskipTests');
    expect(seedBuild?.args).toContain('-Dmaven.repo.local=/omc-m2');
    expect(dockerArgs('rm')).toContainEqual(['rm', '-f', name]);

    expect(marker.credentialFree).toBe(true);
    expect(marker.gate).toBeNull();
    const onDisk = JSON.parse(readFileSync(join(m2RepoDir(roundDir, 'head'), 'seed.json'), 'utf8'));
    expect(onDisk.sha).toBe(headSha);
    expect(onDisk.image).toBe(JAVA_IMAGE);
  });

  it('copies out the sanitized head tree with no .git, no .mvn and no repository declarations', () => {
    seedHead();
    const source = sourceDir(roundDir, 'head');
    expect(existsSync(join(source, 'head.txt'))).toBe(true);
    expect(existsSync(join(source, '.git'))).toBe(false);
    expect(existsSync(join(source, '.mvn'))).toBe(false);
    const pom = readFileSync(join(source, 'pom.xml'), 'utf8');
    expect(pom).not.toContain('<repositories>');
    expect(pom).not.toContain('<extensions>');
    expect(pom).toContain('<dependencies>');
  });

  it('seeds the base arm from the base commit, not the head', () => {
    seedArm({ roundDir, context, arm: 'base', runtime: 'docker', image: JAVA_IMAGE, mirror: DEFAULT_MIRROR });
    expect(existsSync(join(sourceDir(roundDir, 'base'), 'head.txt'))).toBe(false);
    expect(existsSync(join(sourceDir(roundDir, 'base'), 'pom.xml'))).toBe(true);
    expect(JSON.parse(readFileSync(join(m2RepoDir(roundDir, 'base'), 'seed.json'), 'utf8')).sha).toBe(baseSha);
  });

  it('runs the battery offline with the seeded repository read-only and the source copied in', () => {
    seedHead();
    const result = runBattery({ roundDir, context, arm: 'head', runtime: 'docker', image: JAVA_IMAGE, timeoutSec: 60, mavenArgs: ['test'] });
    expect(result.exitCode).toBe(0);
    const create = dockerArgs('create').find((args) => args.includes('--network'))!;
    const name = create[create.indexOf('--name') + 1];
    expect(create[create.indexOf('--network') + 1]).toBe('none');
    expect(create).toContain(`${m2RepoDir(roundDir, 'head')}:/m2:ro`);
    expect(create).not.toContain('-e');
    expect(dockerArgs('cp')).toContainEqual(['cp', '-a', `${sourceDir(roundDir, 'head')}/.`, `${name}:/work`]);
    expect(create[create.indexOf('--user') + 1]).toBe(`${process.getuid?.()}:${process.getgid?.()}`);
    const settings = readDockerCalls().find((call) => call.args[0] === 'exec' && call.args.includes('-i') && call.args.includes(name));
    expect(settings?.input).toBe(mirrorSettings(DEFAULT_MIRROR));
    const exec = dockerArgs('exec').find((args) => args.includes(name) && args.includes('mvn'))!;
    expect(exec.slice(exec.indexOf(name) + 1)).toEqual(['mvn', '-o', '-B', '-ntp', '-s', '/tmp/omc/settings.xml', '-Dmaven.repo.local=/m2', 'test']);
    expect(readFileSync(join(roundDir, 'logs', result.logFile), 'utf8')).toContain('exit 0');
  });

  it('returns the battery exit code and keeps the log of a failing run', () => {
    seedHead();
    const previous = process.env.FAKE_DOCKER_EXEC_EXIT;
    process.env.FAKE_DOCKER_EXEC_EXIT = '3';
    try {
      const result = runBattery({ roundDir, context, arm: 'head', runtime: 'docker', image: JAVA_IMAGE, timeoutSec: 60, mavenArgs: ['test'] });
      expect(result.exitCode).toBe(3);
      expect(readFileSync(join(roundDir, 'logs', result.logFile), 'utf8')).toContain('exit 3');
    } finally {
      if (previous === undefined) delete process.env.FAKE_DOCKER_EXEC_EXIT;
      else process.env.FAKE_DOCKER_EXEC_EXIT = previous;
    }
  });

  it('refuses a battery for an arm that was never seeded, before any container starts', () => {
    const refusal = refusalOf(() => runBattery({ roundDir, context, arm: 'head', runtime: 'docker', image: JAVA_IMAGE, timeoutSec: 60, mavenArgs: ['test'] }));
    expect(refusal.exitCode).toBe(1);
    expect(dockerArgs('create')).toEqual([]);
  });

  it('refuses a battery whose seed was made for another commit', () => {
    seedHead();
    const marker = join(m2RepoDir(roundDir, 'head'), 'seed.json');
    writeFileSync(marker, JSON.stringify({ ...JSON.parse(readFileSync(marker, 'utf8')), sha: baseSha }));
    const refusal = refusalOf(() => runBattery({ roundDir, context, arm: 'head', runtime: 'docker', image: JAVA_IMAGE, timeoutSec: 60, mavenArgs: ['test'] }));
    expect(refusal.exitCode).toBe(1);
    expect(dockerArgs('create')).toHaveLength(1);
  });

  it('gives a writing row its own read-write copy of the seeded repository', () => {
    seedHead();
    runBattery({ roundDir, context, arm: 'head', runtime: 'docker', image: JAVA_IMAGE, timeoutSec: 60, mavenArgs: ['install'], writableRow: 'sdk-write' });
    const own = join(roundDir, 'm2repo-row-sdk-write-head');
    const creates = dockerArgs('create');
    const create = creates[creates.length - 1];
    expect(create).toContain(`${own}:/m2:rw`);
    expect(create).toContain('--user');
    expect(existsSync(join(own, 'artifact.jar'))).toBe(true);
    expect(create).not.toContain(`${m2RepoDir(roundDir, 'head')}:/m2:ro`);
  });

  it('runs the battery as the host user with rootful docker and copies the source with -a', () => {
    const { result, create, copy, name } = batteryWith('docker', '["name=seccomp,profile=default"]');
    expect(result.exitCode).toBe(0);
    expect(create[create.indexOf('--user') + 1]).toBe(`${process.getuid?.()}:${process.getgid?.()}`);
    expect(copy).toEqual(['cp', '-a', `${sourceDir(roundDir, 'head')}/.`, `${name}:/work`]);
  });

  it('drops --user and -a for rootless docker, where root in the container is the host user', () => {
    const { result, create, copy, name } = batteryWith('docker', '["name=rootless","name=seccomp,profile=default"]');
    expect(result.exitCode).toBe(0);
    expect(create).not.toContain('--user');
    expect(copy).toEqual(['cp', `${sourceDir(roundDir, 'head')}/.`, `${name}:/work`]);
  });

  it('drops --user and -a for rootless podman', () => {
    const { result, create, copy, name, bin } = batteryWith('podman', 'true');
    expect(result.exitCode).toBe(0);
    expect(bin).toBe('podman');
    expect(create).not.toContain('--user');
    expect(copy).toEqual(['cp', `${sourceDir(roundDir, 'head')}/.`, `${name}:/work`]);
  });

  it('keeps --user and -a for rootful podman', () => {
    const { create, copy, name, bin } = batteryWith('podman', 'false');
    expect(bin).toBe('podman');
    expect(create[create.indexOf('--user') + 1]).toBe(`${process.getuid?.()}:${process.getgid?.()}`);
    expect(copy).toEqual(['cp', '-a', `${sourceDir(roundDir, 'head')}/.`, `${name}:/work`]);
  });

  it('keeps --user and -a when the runtime does not answer the rootless question', () => {
    const { create, copy, name } = batteryWith('docker', undefined);
    expect(create[create.indexOf('--user') + 1]).toBe(`${process.getuid?.()}:${process.getgid?.()}`);
    expect(copy).toEqual(['cp', '-a', `${sourceDir(roundDir, 'head')}/.`, `${name}:/work`]);
  });

  it('strips repositories, plugin repositories and build extensions and keeps dependencies and plugins', () => {
    const pom = '<project><repositories><repository/></repositories><pluginRepositories><pluginRepository/></pluginRepositories>'
      + '<build><extensions><extension/></extensions><plugins><plugin/></plugins></build><dependencies/></project>';
    const stripped = stripPomRepositories(pom);
    expect(stripped).not.toContain('<repositories>');
    expect(stripped).not.toContain('<pluginRepositories>');
    expect(stripped).not.toContain('<extensions>');
    expect(stripped).toContain('<plugins>');
    expect(stripped).toContain('<dependencies/>');
  });

  it('keeps the seeded repositories out of the artifact scan but still flags a report', () => {
    seedHead();
    writeFileSync(join(m2RepoDir(roundDir, 'head'), 'leak.txt'), 'sk-ant-abcdef1234567890XYZ\n');
    expect(scanArtifacts(roundDir, context)).toEqual([]);
    writeFileSync(join(roundDir, 'report.md'), 'token sk-ant-abcdef1234567890XYZ leaked\n');
    expect(scanArtifacts(roundDir, context)).toEqual(['report.md']);
  });

  it('keeps the plugin extensions flag and strips only the build extensions', () => {
    const pom = '<project><build><extensions><extension/></extensions><plugins><plugin><artifactId>bundle</artifactId>'
      + '<extensions>true</extensions></plugin></plugins></build></project>';
    const stripped = stripPomRepositories(pom);
    expect(stripped).not.toContain('<extension/>');
    expect(stripped).toContain('<extensions>true</extensions>');
  });

  it('removes the symbolic links and the repositories of nested poms from the copied source', () => {
    seedHead();
    const source = sourceDir(roundDir, 'head');
    expect(lexists(join(source, 'escape'))).toBe(false);
    expect(readFileSync(join(source, 'module', 'pom.xml'), 'utf8')).not.toContain('<repositories>');
  });

  it('keeps the code copies out of the artifact scan, not only the seed', () => {
    seedHead();
    const secret = ['sk', 'ant', 'abcdef1234567890XYZ'].join('-');
    for (const dir of ['java-src-head', 'java-src-base', 'm2repo-row-x-head']) {
      mkdirSync(join(roundDir, dir), { recursive: true });
      writeFileSync(join(roundDir, dir, 'leak.txt'), `token ${secret}\n`);
    }
    expect(scanArtifacts(roundDir, context)).toEqual([]);
  });

  it('fails the seed when the Maven build fails: keeps its log and writes no marker', () => {
    withMvnExit('1', () => {
      expect(() => seedHead()).toThrow(/seed build failed \(exit 1\), see logs\/seed-head\.log/);
    });
    expect(existsSync(join(m2RepoDir(roundDir, 'head'), 'seed.json'))).toBe(false);
    expect(readFileSync(join(roundDir, 'logs', 'seed-head.log'), 'utf8')).toContain('exit 1');
    expect(dockerArgs('rm')).toHaveLength(1);
  });

  it('runs seed and battery through the CLI, and a refusal exits with its code', async () => {
    vi.stubEnv('OMC_ENABLE_VERIFY_PR', '1');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const contextPath = join(roundDir, 'context.json');
    writeFileSync(contextPath, JSON.stringify(context));
    const run = (...args: string[]) => {
      const program = new Command();
      verifyPrCommand(program);
      return program.parseAsync(['node', 'omc', 'verify-pr', ...args], { from: 'node' });
    };
    try {
      await run('java', 'seed', roundDir, '--context', contextPath, '--arm', 'head');
      expect(exit).toHaveBeenLastCalledWith(0);
      await run('java', 'battery', roundDir, '--context', contextPath, '--arm', 'head', '--', 'test');
      expect(exit).toHaveBeenLastCalledWith(0);
      const execs = dockerArgs('exec').filter((args) => args.includes('mvn'));
      const battery = execs[execs.length - 1];
      expect(battery.slice(battery.indexOf('mvn'))).toEqual(['mvn', '-o', '-B', '-ntp', '-s', '/tmp/omc/settings.xml', '-Dmaven.repo.local=/m2', 'test']);
      await run('java', 'seed', roundDir, '--context', contextPath, '--arm', 'head', '--image', 'maven:3.9.11-eclipse-temurin-21');
      expect(exit).toHaveBeenLastCalledWith(2);
    } finally {
      exit.mockRestore();
      log.mockRestore();
      error.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('copies export-ignore paths and export-subst text as they are in the commit', () => {
    seedHead();
    const source = sourceDir(roundDir, 'head');
    expect(readFileSync(join(source, 'ignored.txt'), 'utf8')).toBe('kept\n');
    expect(readFileSync(join(source, 'subst.txt'), 'utf8')).toBe('$Format:%H$\n');
  });

  it('does not write the seed marker through a symbolic link the seed container left in the copy', () => {
    const victim = join(root, 'host-file');
    writeFileSync(victim, 'keep me\n');
    const previous = process.env.FAKE_DOCKER_LINK_TARGET;
    process.env.FAKE_DOCKER_LINK_TARGET = victim;
    try {
      seedHead();
    } finally {
      if (previous === undefined) delete process.env.FAKE_DOCKER_LINK_TARGET;
      else process.env.FAKE_DOCKER_LINK_TARGET = previous;
    }
    const marker = join(m2RepoDir(roundDir, 'head'), 'seed.json');
    expect(readFileSync(victim, 'utf8')).toBe('keep me\n');
    expect(lstatSync(marker).isSymbolicLink()).toBe(false);
    expect(JSON.parse(readFileSync(marker, 'utf8')).sha).toBe(headSha);
  });

  it('refuses a copied-out seed that is a symbolic link and leaves the linked directory untouched', () => {
    const victim = join(root, 'victim');
    mkdirSync(victim);
    writeFileSync(join(victim, 'keep.txt'), 'keep me\n');
    symlinkSync('keep.txt', join(victim, 'inner'));
    const previous = process.env.FAKE_DOCKER_COPY_OUT_LINK;
    process.env.FAKE_DOCKER_COPY_OUT_LINK = victim;
    try {
      expect(() => seedHead()).toThrow(/symbolic link/);
    } finally {
      if (previous === undefined) delete process.env.FAKE_DOCKER_COPY_OUT_LINK;
      else process.env.FAKE_DOCKER_COPY_OUT_LINK = previous;
    }
    expect(readFileSync(join(victim, 'keep.txt'), 'utf8')).toBe('keep me\n');
    expect(lstatSync(join(victim, 'inner')).isSymbolicLink()).toBe(true);
    expect(existsSync(join(victim, 'seed.json'))).toBe(false);
    expect(lexists(m2RepoDir(roundDir, 'head'))).toBe(false);
  });

  it('refuses a battery whose seed directory is a symbolic link, before any container starts', () => {
    seedHead();
    const m2 = m2RepoDir(roundDir, 'head');
    const victim = join(root, 'victim-battery');
    mkdirSync(victim);
    writeFileSync(join(victim, 'seed.json'), readFileSync(join(m2, 'seed.json'), 'utf8'));
    rmSync(m2, { recursive: true, force: true });
    symlinkSync(victim, m2);
    const refusal = refusalOf(() => runBattery({ roundDir, context, arm: 'head', runtime: 'docker', image: JAVA_IMAGE, timeoutSec: 60, mavenArgs: ['test'] }));
    expect(refusal.exitCode).toBe(1);
    expect(dockerArgs('create')).toHaveLength(1);
  });

  it('strips build extensions that start with a comment and keeps the plugin extensions flag', () => {
    const pom = '<project><build><extensions><!-- wagon --><extension><artifactId>wagon</artifactId></extension></extensions>'
      + '<plugins><plugin><extensions>true</extensions></plugin></plugins></build></project>';
    const stripped = stripPomRepositories(pom);
    expect(stripped).not.toContain('wagon');
    expect(stripped).toContain('<extensions>true</extensions>');
  });

  it('strips build extensions behind dozens of comments, one of them closed right before the extension', () => {
    const comments = Array.from({ length: 40 }, (_, index) => `<!-- note ${index} -->`).join('');
    const pom = `<project><build><extensions>${comments}<!-- wagon --><extension><artifactId>wagon</artifactId></extension></extensions>`
      + '<plugins><plugin><extensions>true</extensions></plugin></plugins></build></project>';
    const stripped = stripPomRepositories(pom);
    expect(stripped).not.toContain('note 0');
    expect(stripped).not.toContain('wagon');
    expect(stripped).toContain('<extensions>true</extensions>');
  });

  it('leaves a build extensions list of dozens of comments without an extension, and does not backtrack', () => {
    const pom = `<project><build><extensions>${'<!---->'.repeat(30)}true</extensions><plugins/></build></project>`;
    const started = performance.now();
    const stripped = stripPomRepositories(pom);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(stripped).toBe(pom);
  });

  it('reads rootless from the podman field when docker answers no SecurityOptions (a podman-docker shim)', () => {
    const previous = process.env.FAKE_DOCKER_NO_SECURITY_OPTIONS;
    process.env.FAKE_DOCKER_NO_SECURITY_OPTIONS = '1';
    try {
      const { result, create, copy, name, bin } = batteryWith('docker', 'true');
      expect(result.exitCode).toBe(0);
      expect(bin).toBe('docker');
      expect(create).not.toContain('--user');
      expect(copy).toEqual(['cp', `${sourceDir(roundDir, 'head')}/.`, `${name}:/work`]);
    } finally {
      if (previous === undefined) delete process.env.FAKE_DOCKER_NO_SECURITY_OPTIONS;
      else process.env.FAKE_DOCKER_NO_SECURITY_OPTIONS = previous;
    }
  });
});
