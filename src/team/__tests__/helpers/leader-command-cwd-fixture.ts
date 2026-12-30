import { expect, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { git, useMergeFixture } from './merge-fixture.js';

export function nativeDiffQuiet(cwd: string, path: string): number | null {
  return spawnSync('git', ['diff', '--quiet', 'HEAD', '--', path], { cwd, stdio: 'pipe' }).status;
}

export function nativeRoundTrip(cwd: string, path: string): void {
  rmSync(join(cwd, path), { force: true });
  git(cwd, 'checkout', '--', path);
  expect(nativeDiffQuiet(cwd, path)).toBe(0);
}

export function writeProcessFilterScript(repoRoot: string, log: string): void {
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

type MergeContext = ReturnType<typeof useMergeFixture>;

export interface CommandCwdHelpersEnv {
  readonly fixture: MergeContext['fixture'];
  readonly config: MergeContext['config'];
  readonly start: MergeContext['start'];
  readonly events: MergeContext['events'];
  readonly ancestryStatus: MergeContext['ancestryStatus'];
  readonly leaderPolicy: MergeContext['leaderPolicy'];
}

export function createCommandCwdHelpers(env: CommandCwdHelpersEnv) {
  async function mergeWorkerData(content = 'worker\n') {
    const { fixture, config, start } = env;
    const worker = fixture.workers[0];
    const base = git(config.repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'data.txt', content);
    await handle.pollOnce();
    return { sha, base };
  }

  function commandDirectorySetting(value: string): void {
    const { config, leaderPolicy } = env;
    const { repoRoot } = config;
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'omc.autoMergeCommandDirectory', value);
  }

  async function mergeWithCwdRecorder(
    smudge: string,
    setting?: string,
    settingKey = 'omc.autoMergeCommandDirectory',
  ): Promise<string[]> {
    const { fixture, config, start, events, leaderPolicy } = env;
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
    const { config, leaderPolicy, events, ancestryStatus } = env;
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

  return { mergeWorkerData, commandDirectorySetting, mergeWithCwdRecorder, mergeWithComputedFilter };
}
