import { beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

function nativeDiffQuiet(cwd: string, path: string): number | null {
  return spawnSync('git', ['diff', '--quiet', 'HEAD', '--', path], { cwd, stdio: 'pipe' }).status;
}

function nativeRoundTrip(cwd: string, path: string): void {
  rmSync(join(cwd, path), { force: true });
  git(cwd, 'checkout', '--', path);
  expect(nativeDiffQuiet(cwd, path)).toBe(0);
}

function writeProcessFilterScript(repoRoot: string, log: string): void {
  const script = [
    "const fs = require('fs');",
    `const log = ${JSON.stringify(log)};`,
    "fs.appendFileSync(log, 'start ' + process.pid + ' ' + process.cwd() + ' ' + (process.env.GIT_DIR || '') + '\\n');",
    'function readExact(n) {',
    '  const buffer = Buffer.alloc(n);',
    '  let offset = 0;',
    '  while (offset < n) {',
    '    const read = fs.readSync(0, buffer, offset, n - offset, null);',
    '    if (read === 0) process.exit(0);',
    '    offset += read;',
    '  }',
    '  return buffer;',
    '}',
    'function readPacket() {',
    "  const header = readExact(4).toString('ascii');",
    '  const size = parseInt(header, 16);',
    '  if (size === 0) return null;',
    '  return readExact(size - 4);',
    '}',
    'function writePacket(data) {',
    "  process.stdout.write((data.length + 4).toString(16).padStart(4, '0'));",
    '  process.stdout.write(data);',
    '}',
    "function textPacket(text) { writePacket(Buffer.from(text + '\\n', 'utf8')); }",
    "function flush() { process.stdout.write('0000'); }",
    'readPacket();',
    'while (readPacket() !== null) {}',
    "textPacket('git-filter-server');",
    "textPacket('version=2');",
    'flush();',
    'while (readPacket() !== null) {}',
    "textPacket('capability=clean');",
    "textPacket('capability=smudge');",
    'flush();',
    'for (;;) {',
    '  const headers = [];',
    '  for (;;) {',
    '    const packet = readPacket();',
    '    if (packet === null) break;',
    "    headers.push(packet.toString('utf8').replace(/\\n$/, ''));",
    '  }',
    "  let command = '';",
    "  let pathname = '';",
    '  for (const header of headers) {',
    "    if (header.startsWith('command=')) command = header.slice(8);",
    "    if (header.startsWith('pathname=')) pathname = header.slice(9);",
    '  }',
    '  const chunks = [];',
    '  for (;;) {',
    '    const packet = readPacket();',
    '    if (packet === null) break;',
    '    chunks.push(packet);',
    '  }',
    '  const input = Buffer.concat(chunks);',
    "  fs.appendFileSync(log, 'req ' + command + ' ' + pathname + ' ' + process.pid + ' ' + process.cwd() + ' ' + (process.env.GIT_DIR || '') + '\\n');",
    "  textPacket('status=success');",
    '  flush();',
    '  if (input.length > 0) writePacket(input);',
    '  flush();',
    '  flush();',
    '}',
    '',
  ].join('\n');
  writeFileSync(join(repoRoot, '.git', 'process-filter.cjs'), script);
}

describe('auto-merge leader command working directory', () => {
  const context = useMergeFixture();
  const { start, events, ancestryStatus, leaderPolicy } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  async function mergeWorkerData(content = 'worker\n') {
    const worker = fixture.workers[0];
    const base = git(config.repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'data.txt', content);
    await handle.pollOnce();
    return { sha, base };
  }

  it('merges with a filter whose inline script is longer than a file name may be', async () => {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=inline\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const command = `node -e 'process.stdin.pipe(process.stdout); "${'x'.repeat(5000)}"'`;
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.inline.clean', command);
    git(repoRoot, 'config', '--file', policy, 'filter.inline.smudge', command);
    git(repoRoot, 'config', '--file', policy, 'filter.inline.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('runs a .git-private filter executable from the leader checkout', async () => {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, '.git', 'private-pattern'), '^.git/private-line$\n');
    writeFileSync(join(repoRoot, '.git', 'private-clean'), '#!/bin/sh\npattern=$(cat .git/private-pattern)\ngrep -v "$pattern"\n', { mode: 0o755 });
    writeFileSync(join(repoRoot, '.git', 'private-smudge'), "#!/bin/sh\ncat\nprintf '%s\\n' .git/private-line\n", { mode: 0o755 });
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=private\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.private.clean', '.git/private-clean');
    git(repoRoot, 'config', '--file', policy, 'filter.private.smudge', '.git/private-smudge');
    git(repoRoot, 'config', '--file', policy, 'filter.private.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('runs an untracked filter executable from the leader checkout', async () => {
    const { repoRoot, leaderBranch } = config;
    mkdirSync(join(repoRoot, 'tools'));
    writeFileSync(join(repoRoot, 'tools', 'pattern'), '^.git/untracked-line$\n');
    writeFileSync(join(repoRoot, 'tools', 'clean-filter'), '#!/bin/sh\npattern=$(cat tools/pattern)\ngrep -v "$pattern"\n', { mode: 0o755 });
    writeFileSync(join(repoRoot, 'tools', 'smudge-filter'), "#!/bin/sh\ncat\nprintf '%s\\n' .git/untracked-line\n", { mode: 0o755 });
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=untracked\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.untracked.clean', 'tools/clean-filter');
    git(repoRoot, 'config', '--file', policy, 'filter.untracked.smudge', 'tools/smudge-filter');
    git(repoRoot, 'config', '--file', policy, 'filter.untracked.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it.each(['sh plain-smudge.sh', 'sh < plain-smudge.sh'])('runs a filter that names an untracked root file from the leader checkout: %s', async (smudge) => {
    const { repoRoot, leaderBranch } = config;
    const redirected = smudge.includes('<');
    writeFileSync(join(repoRoot, 'plain-smudge.sh'), redirected ? "printf 'worker\\n'\n" : 'cat\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=plain\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'worker\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.plain.clean', 'cat');
    git(repoRoot, 'config', '--file', policy, 'filter.plain.smudge', smudge);
    git(repoRoot, 'config', '--file', policy, 'filter.plain.required', 'true');

    const { sha } = await mergeWorkerData('worker\nmore\n');
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker\nmore');
  });

  it('follows a symlink in .git before a parent segment of a merge message path', async () => {
    const { repoRoot, leaderBranch } = config;
    const outside = join(repoRoot, '..', 'messages');
    mkdirSync(join(outside, 'inner'), { recursive: true });
    writeFileSync(join(outside, 'message'), 'message beside the link target\n');
    symlinkSync(join(outside, 'inner'), join(repoRoot, '.git', 'message-link'));
    git(repoRoot, 'config', `branch.${leaderBranch}.mergeOptions`, '-F .git/message-link/../message');
    const worker = fixture.workers[0];
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'log', '-1', '--format=%s')).toBe('message beside the link target');
  });

  it('keeps a redirection from .git relative to the leader checkout', async () => {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, '.git', 'redirect-tail'), '.git/redirected-line\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=redirect\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.redirect.clean', "grep -v '^.git/redirected-line$'");
    git(repoRoot, 'config', '--file', policy, 'filter.redirect.smudge',
      "cat; cat < .git/redirect-tail; printf '%s\\n' .git/redirected-line; cat .git/redirect-tail");
    git(repoRoot, 'config', '--file', policy, 'filter.redirect.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('runs a filter whose inline Python code opens a quoted leader file name with a space', async () => {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, 'private tail.txt'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=python\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.python.clean', "grep -v '^private$'");
    git(repoRoot, 'config', '--file', policy, 'filter.python.smudge',
      `cat; python3 -c 'print(open("private tail.txt").read(), end="")'`);
    git(repoRoot, 'config', '--file', policy, 'filter.python.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('uses git rev-parse --show-toplevel and the Git environment of native Git inside a filter', async () => {
    const { repoRoot } = config;
    const log = join(repoRoot, '..', 'top-filter-log');
    writeFileSync(join(repoRoot, '.git', 'top-filter'), [
      '#!/bin/sh',
      `printf '%s|%s|%s|%s|%s\\n' "$PWD" "\${GIT_DIR}" "\${GIT_WORK_TREE}" "\${GIT_INDEX_FILE}" "$(git rev-parse --show-toplevel 2>&1)" >> ${JSON.stringify(log)}`,
      'cat',
      '',
    ].join('\n'), { mode: 0o755 });
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=top\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.top.clean', '.git/top-filter');
    git(repoRoot, 'config', '--file', policy, 'filter.top.smudge', '.git/top-filter');
    git(repoRoot, 'config', '--file', policy, 'filter.top.required', 'true');

    nativeRoundTrip(repoRoot, 'data.txt');
    const nativeLines = readFileSync(log, 'utf-8').trim().split('\n');
    expect(nativeLines.length).toBeGreaterThan(0);
    rmSync(log);

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    const lines = readFileSync(log, 'utf-8').trim().split('\n');
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(nativeLines).toContain(line);
  });

  it('runs a long-running process filter from the leader checkout', async () => {
    const { repoRoot, leaderBranch } = config;
    const log = join(repoRoot, '..', 'process-filter-log');
    writeProcessFilterScript(repoRoot, log);
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=long\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    writeFileSync(join(repoRoot, 'second.txt'), 'base second\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt', 'second.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.long.process', 'node .git/process-filter.cjs');
    git(repoRoot, 'config', '--file', policy, 'filter.long.required', 'true');

    rmSync(join(repoRoot, 'data.txt'), { force: true });
    git(repoRoot, 'checkout', '--', 'data.txt');
    const nativeLines = readFileSync(log, 'utf-8').trim().split('\n');
    expect(nativeLines.some(line => line.startsWith('req smudge data.txt '))).toBe(true);
    rmSync(log, { force: true });

    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    const sha = await fixture.commitFile(worker.name, 'second.txt', 'worker second\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
    const lines = readFileSync(log, 'utf-8').trim().split('\n');
    const requests = lines.filter(line => line.startsWith('req '));
    expect(requests.some(line => line.includes(' data.txt '))).toBe(true);
    expect(requests.some(line => line.includes(' second.txt '))).toBe(true);
    for (const line of lines) {
      const fields = line.trimEnd().split(' ');
      if (fields[0] === 'start') {
        expect(fields[2]).toBe(repoRoot);
        expect(fields[3] ?? '').toBe('');
      } else {
        expect(fields[4]).toBe(repoRoot);
        expect(fields[5] ?? '').toBe('');
      }
    }
    const byPid = new Map<string, Set<string>>();
    for (const request of requests) {
      const [, , pathname, pid] = request.split(' ');
      const paths = byPid.get(pid ?? '') ?? new Set<string>();
      paths.add(pathname ?? '');
      byPid.set(pid ?? '', paths);
    }
    expect([...byPid.values()].some(paths => paths.size >= 2)).toBe(true);
  });

  it('prefixes quoted and unquoted merge driver temporaries relative to the leader', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'driver-log');
    writeFileSync(join(repoRoot, '.git', 'merge-driver'), [
      '#!/bin/sh',
      '{',
      `  printf 'pwd=%s\\n' "$PWD"`,
      `  printf 'merger_dir=%s\\n' "$(cd "$(dirname "$1")" && pwd)"`,
      `  printf 'argc=%s\\n' "$#"`,
      `  printf 'arg=%s\\n' "$@"`,
      `} >> ${JSON.stringify(log)}`,
      '[ -f "$1" ] && [ -f "$2" ] && [ -f "$3" ] || exit 1',
      'cat "$3" > "$2"',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 });
    writeFileSync(join(repoRoot, '.gitattributes'), 'conflict.txt merge=leader\n');
    writeFileSync(join(repoRoot, 'conflict.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'conflict.txt');
    git(repoRoot, 'commit', '-m', 'base conflict');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'merge.leader.driver',
      `.git/merge-driver %O '%A' "%B" %L %P %% %S %X %Y`);
    writeFileSync(join(repoRoot, 'conflict.txt'), 'leader\n');
    git(repoRoot, 'add', 'conflict.txt');
    git(repoRoot, 'commit', '-m', 'leader change');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'conflict.txt', 'worker\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    const lines = readFileSync(log, 'utf-8').trim().split('\n');
    const pwd = lines.find(line => line.startsWith('pwd='))?.slice(4);
    const mergerDir = lines.find(line => line.startsWith('merger_dir='))?.slice(11);
    const argc = lines.find(line => line.startsWith('argc='))?.slice(5);
    const args = lines.filter(line => line.startsWith('arg=')).map(line => line.slice(4));
    expect(pwd).toBe(repoRoot);
    expect(mergerDir).toBe(join(repoRoot, '.omc', 'team', fixture.teamName, 'merger'));
    expect(argc).toBe('9');
    expect(args[3]).toBe('7');
    expect(args[4]).toBe('conflict.txt');
    expect(args[5]).toBe('%');
  });

  it.each([
    ['escaped', 'cat \\%B > \\%A'],
    ['escaped inside a quoted script', "sh -c 'cat \\%B > \\%A'"],
  ])('runs a merge driver with %s placeholders from the leader checkout', async (_name, driver) => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    writeFileSync(join(repoRoot, '.gitattributes'), 'conflict.txt merge=escaped\n');
    writeFileSync(join(repoRoot, 'conflict.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'conflict.txt');
    git(repoRoot, 'commit', '-m', 'base conflict');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'omc.autoMergeCommandDirectory', 'leader');
    git(repoRoot, 'config', 'merge.escaped.driver', driver);
    writeFileSync(join(repoRoot, 'conflict.txt'), 'leader\n');
    git(repoRoot, 'commit', '-am', 'leader change');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'conflict.txt', 'worker\n');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(join(repoRoot, 'conflict.txt'), 'utf8')).toBe('worker\n');
  });

  it('runs a filter that reads the Git directory of a leader linked worktree', async () => {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(repoRoot, 'checkout', '--detach');
    const leaderCheckout = join(repoRoot, '..', 'leader-worktree');
    git(repoRoot, 'worktree', 'add', '-q', '--force', leaderCheckout, leaderBranch);
    const gitDir = git(leaderCheckout, 'rev-parse', '--absolute-git-dir');
    writeFileSync(join(gitDir, 'extra'), 'leader\n');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'omc.autoMergeCommandDirectory', 'leader');
    git(repoRoot, 'config', '--file', policy, 'filter.linked.clean', 'cat');
    git(repoRoot, 'config', '--file', policy, 'filter.linked.smudge',
      'cat; cat "$(git rev-parse --git-dir)/extra" >/dev/null || exit 1');
    git(repoRoot, 'config', '--file', policy, 'filter.linked.required', 'true');

    const worker = fixture.workers[0];
    git(worker.worktreePath, 'reset', '--hard', base);
    writeFileSync(join(worker.worktreePath, '.gitattributes'), 'data.txt filter=linked\n');
    git(worker.worktreePath, 'add', '.gitattributes');
    git(worker.worktreePath, 'commit', '-m', 'add linked worktree filter');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  function commandDirectorySetting(value: string): void {
    const { repoRoot } = config;
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'omc.autoMergeCommandDirectory', value);
  }

  async function mergeWithCwdRecorder(
    smudge: string,
    setting?: string,
    settingKey = 'omc.autoMergeCommandDirectory',
  ): Promise<string[]> {
    const { repoRoot } = config;
    const marker = join(repoRoot, '..', 'recorded-cwds');
    const bin = join(repoRoot, '..', 'record-bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'record-cwd-filter'), [
      '#!/bin/sh',
      `pwd >> ${JSON.stringify(marker)}`,
      'cat',
      '',
    ].join('\n'), { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
    writeFileSync(join(repoRoot, '0-marker.txt'), 'old\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '0-marker.txt', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base marker');
    const policy = leaderPolicy();
    if (setting !== undefined) git(repoRoot, 'config', '--file', policy, settingKey, setting);
    const command = `${smudge}; record-cwd-filter`;
    git(repoRoot, 'config', '--file', policy, 'filter.cwdrec.clean', command);
    git(repoRoot, 'config', '--file', policy, 'filter.cwdrec.smudge', command);
    git(repoRoot, 'config', '--file', policy, 'filter.cwdrec.required', 'true');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=cwdrec\n');
    git(repoRoot, 'add', '.gitattributes');
    git(repoRoot, 'commit', '-m', 'base attributes');
    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const handle = await start();
    rmSync(marker, { force: true });
    await handle.registerWorker(worker.name, base);
    await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    await handle.pollOnce();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    return readFileSync(marker, 'utf-8').trim().split('\n');
  }

  async function mergeWithComputedFilter(smudge: string): Promise<void> {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, '.git', 'extra'), 'private\n');
    mkdirSync(join(repoRoot, 'private-filter'));
    writeFileSync(join(repoRoot, 'private-filter', 'extra.tail'), 'private\n');
    mkdirSync(join(repoRoot, '0-tools'));
    writeFileSync(join(repoRoot, '0-tools', 'keep.txt'), 'keep\n');
    mkdirSync(join(repoRoot, 'local-filter'));
    writeFileSync(join(repoRoot, 'local-filter', 'a.tail'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=computed\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', '0-tools/keep.txt', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'omc.autoMergeCommandDirectory', 'leader');
    git(repoRoot, 'config', '--file', policy, 'filter.computed.clean', "grep -v '^private$'");
    git(repoRoot, 'config', '--file', policy, 'filter.computed.smudge', smudge);
    git(repoRoot, 'config', '--file', policy, 'filter.computed.required', 'true');
    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  }

  it.each([
    ['a direct .git path', 'cat; cat .git/extra >/dev/null'],
    ['a .git path in a redirection', 'cat; cat < .git/extra >/dev/null'],
    ['a quoted .git path', 'cat; cat ".git/extra" >/dev/null'],
    ['a single-quoted .git path', "cat; cat '.git/extra' >/dev/null"],
    ['a .git path inside a quoted script', "cat; sh -c 'cat .git/extra >/dev/null'"],
    ['a .git path inside nested quoted scripts', "cat; sh -ec 'cat; sh -c \"cat .git/extra >/dev/null\"'"],
    ['a .git path after shell options', 'cat; env sh -c -e -- "cat; cat .git/extra >/dev/null"'],
    ['a .git path inside an evaluated string', "cat; eval 'cat; cat .git/extra >/dev/null'"],
    ['a quoted name with brackets', "cat; cat '.git/filter[1]' >/dev/null"],
    ['a name with escaped brackets', 'cat; cat .git/filter\\[1\\] >/dev/null'],
    ['a name with an equals sign', 'cat; cat .git/a=b >/dev/null'],
    ['a parent segment before .git', 'cat; cat 0-tools/../.git/extra >/dev/null'],
    ['a path split by a line continuation', 'cat; cat .git/\\\nextra >/dev/null'],
    ...(process.platform === 'win32' ? [] : [
      ['a quoted name with shell operators', 'cat; cat ".git/a;b|c(d)&<e>" >/dev/null'],
      ['a quoted name with expansion characters', "cat; cat '.git/a$b`c`{d}' >/dev/null"],
    ]),
  ])('runs a filter with a literal leader path from the leader checkout: %s', async (_name, smudge) => {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, '.git', 'extra'), 'private\n');
    const names = process.platform === 'win32' ? ['filter[1]', 'a=b'] : ['filter[1]', 'a=b', 'a;b|c(d)&<e>', 'a$b`c`{d}'];
    for (const name of names) writeFileSync(join(repoRoot, '.git', name), 'private\n');
    mkdirSync(join(repoRoot, '0-tools'));
    writeFileSync(join(repoRoot, '0-tools', 'keep.md'), 'keep\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=literalpath\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', '0-tools/keep.md', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.literalpath.clean', 'cat');
    git(repoRoot, 'config', '--file', policy, 'filter.literalpath.smudge', smudge);
    git(repoRoot, 'config', '--file', policy, 'filter.literalpath.required', 'true');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('runs a filter that names an untracked leader file with a space in quotes', async () => {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, 'private tail.txt'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=quotedtail\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.quotedtail.clean', 'cat');
    git(repoRoot, 'config', '--file', policy, 'filter.quotedtail.smudge', "cat; cat 'private tail.txt' >/dev/null");
    git(repoRoot, 'config', '--file', policy, 'filter.quotedtail.required', 'true');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it.each([
    ['a word ending in .git such as origin/.git', ': origin/.git'],
    ['a URL', ': https://example.com/.git/extra'],
    ['an absolute path', ': @ROOT@/.git/local'],
    ['an absolute path inside a quoted script', 'sh -c "cat @ROOT@/.git/local >/dev/null"'],
    ['a bare .git word', ': .git'],
    ['a tracked relative path', ': 0-marker.txt'],
    ['a variable', ': "$F"'],
    ['a path after $PWD', 'cat "$PWD/.git/extra" >/dev/null 2>&1 || true'],
    ['a path from a command substitution', 'cat "$(git rev-parse --git-dir)/extra" >/dev/null 2>&1 || true'],
    ['a glob', ': local-filter/*.tail'],
    ['a glob inside .git', ': .git/*'],
  ])('keeps a filter with %s in the merger checkout', async (_name, command) => {
    const { repoRoot } = config;
    const cwds = await mergeWithCwdRecorder(command.replaceAll('@ROOT@', repoRoot));
    expect(cwds.length).toBeGreaterThan(0);
    expect(cwds).toContain(join(repoRoot, '.omc', 'team', fixture.teamName, 'merger'));
  });

  it('runs a filter with a variable path from the leader checkout when the setting is leader', async () => {
    await mergeWithComputedFilter('cat; F=.git/extra; cat "$F" >/dev/null');
  });

  it('runs a filter with a function-computed path from the leader checkout when the setting is leader', async () => {
    await mergeWithComputedFilter('cat; emit() { cat "private-filter/$1.tail"; }; emit extra');
  });

  it('runs a filter that changes directory before reading a leader path when the setting is leader', async () => {
    await mergeWithComputedFilter('cat; cd 0-tools && cat ../.git/extra >/dev/null');
  });

  it('runs a filter with a loop-computed path from the leader checkout when the setting is leader', async () => {
    await mergeWithComputedFilter('cat; for f in extra; do cat "private-filter/$f.tail"; done >/dev/null');
  });

  it('runs a filter with a glob path from the leader checkout when the setting is leader', async () => {
    await mergeWithComputedFilter('cat; cat local-filter/*.tail >/dev/null');
  });

  it('defaults to auto and leaves a computed filter command in the merger', async () => {
    const { repoRoot } = config;
    const cwds = await mergeWithCwdRecorder(': "$F"');
    expect(cwds.length).toBeGreaterThan(0);
    expect(cwds).toContain(join(repoRoot, '.omc', 'team', fixture.teamName, 'merger'));
  });

  it('runs a computed filter command in the leader with omc.autoMergeCommandDirectory=leader', async () => {
    const { repoRoot } = config;
    const cwds = await mergeWithCwdRecorder(': "$F"', 'leader');
    expect(cwds.length).toBeGreaterThan(0);
    expect(cwds.every(cwd => cwd === repoRoot)).toBe(true);
  });

  it('runs a literal leader-path filter in the merger with omc.autoMergeCommandDirectory=merge', async () => {
    const { repoRoot } = config;
    const cwds = await mergeWithCwdRecorder(': .git/extra', 'merge');
    expect(cwds.length).toBeGreaterThan(0);
    expect(cwds).toContain(join(repoRoot, '.omc', 'team', fixture.teamName, 'merger'));
  });

  it('reads omc.autoMergeCommandDirectory case-insensitively', async () => {
    const { repoRoot } = config;
    const cwds = await mergeWithCwdRecorder(': "$F"', 'leader', 'OMC.AutoMergeCommandDirectory');
    expect(cwds.length).toBeGreaterThan(0);
    expect(cwds.every(cwd => cwd === repoRoot)).toBe(true);
  });

  it.each([
    ['after an option', ': --file=.git/extra'],
    ['after an assignment', 'F=.git/extra; : "$F"'],
    ['outside the checkout', ': ../outside-tool'],
  ])('runs a filter with a leader path %s from the leader checkout', async (_name, smudge) => {
    const { repoRoot } = config;
    writeFileSync(join(repoRoot, '..', 'outside-tool'), 'tool\n');
    const cwds = await mergeWithCwdRecorder(smudge);
    expect(cwds.length).toBeGreaterThan(0);
    expect(cwds.every(cwd => cwd === repoRoot)).toBe(true);
  });

  it.each([
    ['a parent directory', ': ..'],
    ['a missing path outside the checkout', ': ../missing-tool'],
    ['an option with a tracked path', ': --file=data.txt'],
  ])('leaves a filter that names %s in the merger', async (_name, smudge) => {
    const { repoRoot } = config;
    const cwds = await mergeWithCwdRecorder(smudge);
    expect(cwds).toContain(join(repoRoot, '.omc', 'team', fixture.teamName, 'merger'));
  });

  it.each([
    ['in double quotes', ': "0-marker file.txt"'],
    ['in single quotes', ": '0-marker file.txt'"],
    ['quoted in part', ': 0-marker" file.txt"'],
    ['after an option', ': --file="0-marker file.txt"'],
    ['inside a quoted script', `sh -c ': "0-marker file.txt"'`],
  ])('does not split a tracked file name with a space %s', async (_name, smudge) => {
    const { repoRoot } = config;
    writeFileSync(join(repoRoot, '0-marker file.txt'), 'tracked\n');
    git(repoRoot, 'add', '0-marker file.txt');
    git(repoRoot, 'commit', '-m', 'file name with a space');
    writeFileSync(join(repoRoot, 'file.txt'), 'untracked\n');
    const cwds = await mergeWithCwdRecorder(smudge);
    expect(cwds).toContain(join(repoRoot, '.omc', 'team', fixture.teamName, 'merger'));
  });

  it('mentions omc.autoMergeCommandDirectory when a risky filter fails at startup', async () => {
    const { repoRoot } = config;
    writeFileSync(join(repoRoot, '.git', 'extra'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), 'data.txt filter=fail\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.fail.clean', 'cat');
    git(repoRoot, 'config', '--file', policy, 'filter.fail.smudge', 'cat; cd .git && cat extra >/dev/null');
    git(repoRoot, 'config', '--file', policy, 'filter.fail.required', 'true');
    await expect(start()).rejects.toThrow(/smudge filter[\s\S]*git config omc\.autoMergeCommandDirectory leader/);
  });

  it('mentions omc.autoMergeCommandDirectory when a risky merge driver fails', async () => {
    const { repoRoot } = config;
    writeFileSync(join(repoRoot, '.git', 'extra'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), 'data.txt merge=fail\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    git(repoRoot, 'config', '--file', leaderPolicy(), 'merge.fail.driver', 'cd .git && cat extra >/dev/null');
    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    writeFileSync(join(repoRoot, 'data.txt'), 'leader\n');
    git(repoRoot, 'commit', '-am', 'leader data');
    await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_conflict' }));
    const inbox = join(repoRoot, '.omc', 'state', 'team', fixture.teamName, 'leader', 'inbox.md');
    expect(readFileSync(inbox, 'utf-8')).toContain('git config omc.autoMergeCommandDirectory leader');
  });

  it('does not mention omc.autoMergeCommandDirectory for a plain conflict', async () => {
    const { repoRoot } = config;
    writeFileSync(join(repoRoot, '.gitattributes'), 'data.txt filter=ok\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.ok.clean', 'cat');
    git(repoRoot, 'config', '--file', policy, 'filter.ok.smudge', 'cat; : "$OMC_TEST_UNSET"');
    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    writeFileSync(join(repoRoot, 'data.txt'), 'leader\n');
    git(repoRoot, 'commit', '-am', 'leader data');
    await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_conflict' }));
    expect(JSON.stringify(events())).not.toContain('omc.autoMergeCommandDirectory');
  });

  it('stops with a clear error for an unknown omc.autoMergeCommandDirectory value', async () => {
    commandDirectorySetting('bogus');
    await expect(start()).rejects.toThrow(/omc\.autoMergeCommandDirectory.*auto.*leader.*merge/i);
  });

  it('mentions omc.autoMergeCommandDirectory when a risky filter left in the merger fails', async () => {
    const { repoRoot } = config;
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.fail.clean', 'cat');
    git(repoRoot, 'config', '--file', policy, 'filter.fail.smudge', 'cat; cat "$OMC_TEST_MISSING_PATH"');
    git(repoRoot, 'config', '--file', policy, 'filter.fail.required', 'true');
    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    writeFileSync(join(worker.worktreePath, '.gitattributes'), 'data.txt filter=fail\n');
    git(worker.worktreePath, 'add', '.gitattributes');
    git(worker.worktreePath, 'commit', '-m', 'add failing filter');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_conflict' }));
    expect(JSON.stringify(events())).toContain('omc.autoMergeCommandDirectory');
    const inbox = join(repoRoot, '.omc', 'state', 'team', fixture.teamName, 'leader', 'inbox.md');
    expect(readFileSync(inbox, 'utf-8')).toContain('omc.autoMergeCommandDirectory');
  });

  it('does not mention omc.autoMergeCommandDirectory when nothing fails', async () => {
    const { repoRoot } = config;
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.ok.clean', 'cat');
    git(repoRoot, 'config', '--file', policy, 'filter.ok.smudge', 'cat; : "$OMC_TEST_UNSET"');
    git(repoRoot, 'config', '--file', policy, 'filter.ok.required', 'true');
    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    writeFileSync(join(worker.worktreePath, '.gitattributes'), 'data.txt filter=ok\n');
    git(worker.worktreePath, 'add', '.gitattributes');
    git(worker.worktreePath, 'commit', '-m', 'add working filter');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(JSON.stringify(events())).not.toContain('omc.autoMergeCommandDirectory');
    const inbox = join(repoRoot, '.omc', 'state', 'team', fixture.teamName, 'leader', 'inbox.md');
    expect(readFileSync(inbox, 'utf-8')).not.toContain('omc.autoMergeCommandDirectory');
  });
});

describe('auto-merge leader command working directory with a space and quote', () => {
  const context = useMergeFixture({ workerCount: 1, repoDir: "repo with space and 'quote'" });
  const { start, events, ancestryStatus, leaderPolicy } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  it('runs a leader-private filter from a leader checkout whose path has a space and quote', async () => {
    const { repoRoot, leaderBranch } = config;
    expect(repoRoot).toContain("space and 'quote'");
    writeFileSync(join(repoRoot, '.git', 'space-tail'), '.git/space-line\n');
    writeFileSync(join(repoRoot, '.git', 'space-smudge'), '#!/bin/sh\ncat\ncat .git/space-tail\n', { mode: 0o755 });
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=space\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.space.clean', "grep -v '^.git/space-line$'");
    git(repoRoot, 'config', '--file', policy, 'filter.space.smudge', '.git/space-smudge');
    git(repoRoot, 'config', '--file', policy, 'filter.space.required', 'true');
    rmSync(join(repoRoot, 'data.txt'), { force: true });
    git(repoRoot, 'checkout', '--', 'data.txt');
    expect(nativeDiffQuiet(repoRoot, 'data.txt')).toBe(0);

    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });
});
