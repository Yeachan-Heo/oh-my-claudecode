/**
 * Test doubles for verify-pr: `gh`, `docker` and `podman` scripts placed first on PATH, and a local git origin.
 * The scripts log every call (argv, and stdin when `--input` is used) and answer from rules that tests write.
 * `docker exec` runs the command on the host in the `-w` directory, with HOME set to the fake container home.
 * `docker run` succeeds only with `-d`; with the image `omc-test/stuck-pull` it never returns. `podman` is the same script.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

export interface GhRule {
  /** Matched as a substring of the joined gh argv; the first matching rule answers. */
  match: string;
  stdout?: string;
  stderr?: string;
  code?: number;
}

const GH_SCRIPT = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const dir = __dirname;
const args = process.argv.slice(2);
let input = '';
if (args.includes('--input')) input = fs.readFileSync(0, 'utf8');
fs.appendFileSync(path.join(dir, 'gh.log'), JSON.stringify({ args, input }) + '\\n');
const rules = JSON.parse(fs.readFileSync(path.join(dir, 'gh-rules.json'), 'utf8'));
const line = args.join(' ');
const rule = rules.find((r) => line.includes(r.match));
if (!rule) {
  process.stderr.write('fake gh: no rule for ' + line + '\\n');
  process.exit(1);
}
process.stdout.write(rule.stdout ?? '');
process.stderr.write(rule.stderr ?? '');
process.exit(rule.code ?? 0);
`;

const DOCKER_SCRIPT = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const dir = __dirname;
const args = process.argv.slice(2);
const home = fs.readFileSync(path.join(dir, 'container-home.txt'), 'utf8').trim();
const rewrite = (s) => s.split('/tmp/home').join(home);
fs.appendFileSync(path.join(dir, 'docker.log'), JSON.stringify({ args, envKeys: Object.keys(process.env).sort() }) + '\\n');
const sub = args[0];
if (sub === 'run' && !args.includes('-d')) {
  process.stderr.write('fake docker: run without -d stays in the foreground\\n');
  process.exit(2);
}
if (sub === 'run' && args.includes('omc-test/stuck-pull')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
if (sub === 'run' || sub === 'rm') {
  process.stdout.write('fake-container-id\\n');
  process.exit(0);
}
if (sub !== 'exec') {
  process.stderr.write('fake docker: unsupported ' + sub + '\\n');
  process.exit(2);
}
let i = 1;
let cwd;
let stdin = false;
const env = { ...process.env, HOME: home };
for (; i < args.length; i++) {
  const a = args[i];
  if (a === '-i') stdin = true;
  else if (a === '-w') cwd = rewrite(args[++i]);
  else if (a === '-e') {
    const kv = args[++i];
    if (kv.includes('=')) {
      const k = kv.slice(0, kv.indexOf('='));
      env[k] = kv.slice(kv.indexOf('=') + 1);
    }
  } else break;
}
const cmd = args.slice(i + 1).map(rewrite);
const input = stdin ? fs.readFileSync(0) : undefined;
const r = cp.spawnSync(cmd[0], cmd.slice(1), { cwd, env, input, stdio: [stdin ? 'pipe' : 'ignore', 'inherit', 'inherit'] });
process.exit(r.status === null ? 124 : r.status);
`;

/** Writes the fake `gh`, `docker` and `podman` executables into `binDir` (created if missing). */
export function installFakeTools(binDir: string, containerHome: string): void {
  mkdirSync(binDir, { recursive: true });
  for (const [name, source] of [['gh', GH_SCRIPT], ['docker', DOCKER_SCRIPT], ['podman', DOCKER_SCRIPT]] as const) {
    writeFileSync(join(binDir, name), source);
    chmodSync(join(binDir, name), 0o755);
  }
  writeFileSync(join(binDir, 'gh-rules.json'), '[]');
  writeFileSync(join(binDir, 'container-home.txt'), containerHome);
}

export function setGhRules(binDir: string, rules: GhRule[]): void {
  writeFileSync(join(binDir, 'gh-rules.json'), JSON.stringify(rules));
}

export function readGhCalls(binDir: string): Array<{ args: string[]; input: string }> {
  const file = join(binDir, 'gh.log');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

export function readDockerCalls(binDir: string): Array<{ args: string[]; envKeys: string[] }> {
  const file = join(binDir, 'docker.log');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/** Prepends `binDir` to PATH; returns the function that restores the previous PATH. */
export function prependPath(binDir: string): () => void {
  const previous = process.env.PATH;
  process.env.PATH = `${binDir}:${previous ?? ''}`;
  return () => {
    process.env.PATH = previous;
  };
}

export interface GitOrigin {
  url: string;
  baseSha: string;
  headSha: string;
}

const GIT = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false'];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', [...GIT, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/**
 * A local origin with `main` (base) and a `feature` branch one commit ahead, published as refs/pull/7/head
 * the way GitHub publishes pull request heads.
 */
export function makeOrigin(root: string): GitOrigin {
  const dir = join(root, 'origin');
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  writeFileSync(join(dir, 'base.txt'), 'base\n');
  git(dir, ['add', 'base.txt']);
  git(dir, ['commit', '-q', '-m', 'base']);
  const baseSha = git(dir, ['rev-parse', 'HEAD']);
  git(dir, ['checkout', '-q', '-b', 'feature']);
  writeFileSync(join(dir, 'head.txt'), 'head\n');
  git(dir, ['add', 'head.txt']);
  git(dir, ['commit', '-q', '-m', 'head']);
  const headSha = git(dir, ['rev-parse', 'HEAD']);
  git(dir, ['update-ref', 'refs/pull/7/head', headSha]);
  git(dir, ['checkout', '-q', 'main']);
  return { url: dir, baseSha, headSha };
}

/** The PR metadata gh returns for PR #7 of octo/repo in the fixture. */
export function prViewJson(origin: GitOrigin, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    number: 7,
    state: 'OPEN',
    headRefOid: origin.headSha,
    baseRefOid: origin.baseSha,
    baseRefName: 'main',
    headRefName: 'feature',
    author: { login: 'carol' },
    ...overrides,
  });
}
