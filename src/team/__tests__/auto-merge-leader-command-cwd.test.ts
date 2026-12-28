import { beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
  const { start, events, ancestryStatus, leaderPolicy, installGitHook } = context;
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

  async function mergeWithSharedSmudge(readMarker: (marker: string) => string | undefined): Promise<{ sha: string }> {
    const { repoRoot } = config;
    writeFileSync(join(repoRoot, '0-marker.txt'), 'old\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '0-marker.txt', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base marker');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.shared.clean', 'cat');
    git(repoRoot, 'config', '--file', policy, 'filter.shared.smudge',
      "cat; cat 0-marker.txt; printf '%s\\n' .git/local");
    git(repoRoot, 'config', '--file', policy, 'filter.shared.required', 'true');
    const marker = readMarker(repoRoot);
    if (marker !== undefined) writeFileSync(join(repoRoot, '.git', 'local'), marker);
    installGitHook('pre-merge-commit', 'grep -qx new 0-marker.txt && grep -qx new data.txt || exit 1');

    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    writeFileSync(join(worker.worktreePath, '.gitattributes'), 'data.txt filter=shared\n');
    writeFileSync(join(worker.worktreePath, '0-marker.txt'), 'new\n');
    git(worker.worktreePath, 'add', '.gitattributes', '0-marker.txt');
    git(worker.worktreePath, 'commit', '-m', 'add shared filter and marker');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    await handle.pollOnce();
    return { sha };
  }

  it('runs a shared smudge filter in the merger when a printed .git path is missing in the leader', async () => {
    const { repoRoot, leaderBranch } = config;
    const { sha } = await mergeWithSharedSmudge(() => undefined);

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('keeps the leader checkout when a printed .git path exists in the leader', async () => {
    // The path only appears as printf data, but an existing path cannot be told
    // apart from one the command uses, so the command runs from the leader.
    const { sha } = await mergeWithSharedSmudge(() => 'present\n');

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_conflict' }));
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(1);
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
