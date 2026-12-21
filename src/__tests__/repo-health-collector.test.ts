import { spawn, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, delimiter, dirname, join } from 'path';
import { pathToFileURL } from 'url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  COLLECTOR,
  CSV_HEADER,
  ISSUES,
  MERGED_AND_OPEN_PRS,
  REPO_ROOT,
  SKILLS_DIR,
  THREE_OPEN_PRS,
  idFromCanonical,
  readRows,
  repositoryId,
  rows,
  runCollector,
  writeFakeGh,
} from './helpers/repo-health-fixtures.js';

describe.skipIf(process.platform === 'win32')('repo-health collect-metrics.mjs', () => {
  let root: string;
  let okDir: string;
  let mergedDir: string;
  let failDir: string;
  const inheritedGhEnv: Record<string, string | undefined> = {};

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-repo-health-'));
    for (const key of ['GH_REPO', 'GH_HOST', 'GH_CONFIG_DIR']) inheritedGhEnv[key] = process.env[key];
    delete process.env.GH_REPO;
    delete process.env.GH_HOST;
    const isolatedConfig = join(root, 'empty-gh-config');
    mkdirSync(isolatedConfig, { recursive: true });
    process.env.GH_CONFIG_DIR = isolatedConfig;
    okDir = join(root, 'gh-open');
    mergedDir = join(root, 'gh-merged');
    failDir = join(root, 'gh-fail');
    writeFakeGh(okDir, { open: THREE_OPEN_PRS, merged: [] });
    writeFakeGh(mergedDir, {
      open: MERGED_AND_OPEN_PRS.filter((pull) => pull.state === 'OPEN'),
      merged: MERGED_AND_OPEN_PRS.filter((pull) => pull.state === 'MERGED'),
    });
    writeFakeGh(failDir, null);
  });

  afterAll(() => {
    for (const key of ['GH_REPO', 'GH_HOST', 'GH_CONFIG_DIR']) {
      const value = inheritedGhEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('adds the header and one row on the first run', () => {
    const out = join(root, 'first.csv');
    const result = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('initializes a pre-existing empty CSV with one header and one row', () => {
    const out = join(root, 'empty.csv');
    writeFileSync(out, '');
    const result = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe(`${CSV_HEADER}\n2026-12-16,4,3,0,,2\n`);
  });

  it('adds a record separator when the existing CSV has no trailing newline', () => {
    const out = join(root, 'no-newline.csv');
    writeFileSync(out, `${CSV_HEADER}\n2026-12-15,4,3,0,,1`);
    const result = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-15,4,3,0,,1', '2026-12-16,4,3,0,,2']);
  });

  it('appends the next day without repeating the header', () => {
    const out = join(root, 'append-next-day.csv');
    writeFileSync(out, `${CSV_HEADER}\n2026-12-16,4,3,0,,2\n`);
    const result = runCollector(okDir, ['--out', out, '--date', '2026-12-17']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2', '2026-12-17,4,3,0,,2']);
  });

  it('exits 2 and leaves the file unchanged when the date already has a row', () => {
    const out = join(root, 'duplicate.csv');
    const first = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
    expect(first.status, first.stderr).toBe(0);
    const before = readFileSync(out, 'utf8');
    const second = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
    expect(second.status).toBe(2);
    expect(second.stderr).toMatch(/date already present/);
    expect(readFileSync(out, 'utf8')).toBe(before);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('exits 2 and leaves the CSV unchanged when the series lock cannot be acquired', async () => {
    const out = join(root, 'locked.csv');
    writeFileSync(out, `${CSV_HEADER}\n2026-12-15,4,3,0,,1\n`);
    const before = readFileSync(out, 'utf8');
    const ready = join(root, 'lock-ready');
    const release = join(root, 'lock-release');
    const helper = pathToFileURL(join(REPO_ROOT, 'scripts', 'lib', 'state-lock.mjs')).href;
    const holder = spawn(process.execPath, ['--input-type=module', '-e', `
      import { withStateFileLockSync } from ${JSON.stringify(helper)};
      import { existsSync, writeFileSync } from 'node:fs';
      const out = process.env.HOLD_OUT;
      const ready = process.env.HOLD_READY;
      const release = process.env.HOLD_RELEASE;
      withStateFileLockSync(out, () => {
        writeFileSync(ready, 'ready');
        while (!existsSync(release)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      });
    `], {
      env: { ...process.env, HOLD_OUT: out, HOLD_READY: ready, HOLD_RELEASE: release },
      stdio: 'ignore',
    });
    const holderExit = new Promise<void>((resolve) => holder.once('exit', () => resolve()));
    try {
      const deadline = Date.now() + 5000;
      while (!existsSync(ready) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(existsSync(ready)).toBe(true);
      const result = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/could not lock/);
      expect(readFileSync(out, 'utf8')).toBe(before);
    } finally {
      writeFileSync(release, 'release');
      await holderExit;
    }
  });

  it('serializes concurrent runs for the same date and writes one row', async () => {
    const slowDir = join(root, 'gh-slow');
    writeFakeGh(slowDir, { open: THREE_OPEN_PRS, merged: [] }, ISSUES, 1);
    const out = join(root, 'concurrent.csv');
    const run = () => new Promise<{ status: number | null; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [COLLECTOR, '--out', out, '--date', '2026-12-16'], {
        env: { ...process.env, PATH: `${slowDir}${delimiter}${process.env.PATH ?? ''}` },
      });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.once('exit', (status) => resolve({ status, stderr }));
    });
    const results = await Promise.all([run(), run()]);
    expect(results.map((result) => result.status).sort()).toEqual([0, 2]);
    expect(results.find((result) => result.status === 2)?.stderr).toMatch(/date already present/);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('counts merged pull requests and the median merge time inside the 7-day window', () => {
    const out = join(root, 'merged.csv');
    const result = runCollector(mergedDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,1,2,17,2']);
  });

  it('excludes merged responses with missing or exclusive-end timestamps', () => {
    const excludeDir = join(root, 'gh-exclude-merged');
    writeFakeGh(excludeDir, {
      open: [],
      merged: [
        { number: 40, state: 'MERGED', createdAt: '2026-12-10T00:00:00Z', mergedAt: '2026-12-10T05:00:00Z' },
        { number: 41, state: 'MERGED', createdAt: '2026-12-15T00:00:00Z', mergedAt: '2026-12-17T00:00:00Z' },
        { number: 42, state: 'MERGED', createdAt: '2026-12-15T00:00:00Z', mergedAt: null },
      ],
    });
    const out = join(root, 'exclude-merged.csv');
    const result = runCollector(excludeDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,0,1,5,2']);
  });

  it('uses the middle value for an odd number of merged pull requests', () => {
    const oddDir = join(root, 'gh-odd-merged');
    writeFakeGh(oddDir, {
      open: [],
      merged: [
        { number: 30, state: 'MERGED', createdAt: '2026-12-13T00:00:00Z', mergedAt: '2026-12-13T10:00:00Z' },
        { number: 31, state: 'MERGED', createdAt: '2026-12-10T00:00:00Z', mergedAt: '2026-12-10T05:00:00Z' },
        { number: 32, state: 'MERGED', createdAt: '2026-12-11T00:00:00Z', mergedAt: '2026-12-12T00:00:00Z' },
      ],
    });
    const out = join(root, 'odd-merged.csv');
    const result = runCollector(oddDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,0,3,10,2']);
  });

  it('bounds the merged pull request search at the requested date', () => {
    const out = join(root, 'bounded.csv');
    const argsLog = join(root, 'gh-args-bounded.log');
    const result = runCollector(mergedDir, ['--out', out, '--date', '2026-12-16'], { GH_ARGS_LOG: argsLog });
    expect(result.status, result.stderr).toBe(0);
    const lines = readFileSync(argsLog, 'utf8').split('\n');
    const mergedLine = lines.find((line) => line.startsWith('pr list ') && line.includes('--state merged'));
    expect(mergedLine).toContain('--search merged:2026-12-10..2026-12-16');
    expect(mergedLine).toContain('--limit 1000');
  });

  it('exits 2 and leaves an existing file unchanged when gh fails', () => {
    const out = join(root, 'fail.csv');
    writeFileSync(out, 'OLD\n');
    const result = runCollector(failDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status).toBe(2);
    expect(readFileSync(out, 'utf8')).toBe('OLD\n');
  });

  it('exits 2 and writes nothing when the open issue list reaches the 1000-row limit', () => {
    const limitDir = join(root, 'gh-issue-limit');
    writeFakeGh(limitDir, { open: THREE_OPEN_PRS, merged: [] }, rows(1000, (number) => ({ number, labels: [] })));
    const out = join(root, 'issue-limit.csv');
    const result = runCollector(limitDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/truncated at 1000/);
    expect(existsSync(out)).toBe(false);
  });

  it('exits 2 and writes nothing when the open pull request list reaches the 1000-row limit', () => {
    const limitDir = join(root, 'gh-pr-limit');
    writeFakeGh(limitDir, {
      open: rows(1000, (number) => ({ number, state: 'OPEN', createdAt: '2026-12-01T00:00:00Z', mergedAt: null })),
      merged: [],
    });
    const out = join(root, 'pr-limit.csv');
    const result = runCollector(limitDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/truncated at 1000/);
    expect(existsSync(out)).toBe(false);
  });

  it('writes the default output under the repo OMC state root when run from a subdirectory', () => {
    const repo = join(root, 'nested-repo');
    const sub = join(repo, 'pkg', 'deep');
    mkdirSync(sub, { recursive: true });
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: sub,
      encoding: 'utf8',
      env: { ...process.env, OMC_STATE_DIR: '', PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(join(repo, '.omc', 'repo-health', repositoryId(repo), 'metrics-timeseries.csv')))
      .toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });

  it('runs from a standalone install layout with helpers under hooks/lib', () => {
    const standalone = join(root, 'standalone');
    cpSync(join(SKILLS_DIR, 'repo-health'), join(standalone, 'skills', 'repo-health'), { recursive: true });
    mkdirSync(join(standalone, 'hooks', 'lib'), { recursive: true });
    for (const helper of ['state-root.mjs', 'state-lock.mjs', 'atomic-write.mjs', 'regular-file.mjs', 'windows-search.mjs']) {
      cpSync(join(REPO_ROOT, 'scripts', 'lib', helper), join(standalone, 'hooks', 'lib', helper));
    }
    const out = join(root, 'standalone.csv');
    const result = spawnSync(
      process.execPath,
      [join(standalone, 'skills', 'repo-health', 'scripts', 'collect-metrics.mjs'), '--out', out, '--date', '2026-12-16'],
      {
        cwd: standalone,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('treats an append with a lock-release failure as success', () => {
    const standalone = join(root, 'standalone-release-failure');
    cpSync(join(SKILLS_DIR, 'repo-health'), join(standalone, 'skills', 'repo-health'), { recursive: true });
    mkdirSync(join(standalone, 'hooks', 'lib'), { recursive: true });
    for (const helper of ['state-root.mjs', 'atomic-write.mjs', 'windows-search.mjs']) {
      cpSync(join(REPO_ROOT, 'scripts', 'lib', helper), join(standalone, 'hooks', 'lib', helper));
    }
    const realStateLock = pathToFileURL(join(REPO_ROOT, 'scripts', 'lib', 'state-lock.mjs')).href;
    writeFileSync(
      join(standalone, 'hooks', 'lib', 'state-lock.mjs'),
      `export * from '${realStateLock}';\nexport function withStateFileLockSync(_filePath, callback) {\n  callback();\n  return { acquired: false, value: undefined, callbackRan: true };\n}\n`,
    );
    const out = join(root, 'release-failure.csv');
    const result = spawnSync(
      process.execPath,
      [join(standalone, 'skills', 'repo-health', 'scripts', 'collect-metrics.mjs'), '--out', out, '--date', '2026-12-16'],
      {
        cwd: standalone,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('leaves the previous CSV intact when the atomic write fails', () => {
    const out = join(root, 'write-fail.csv');
    const existingRows = Array.from({ length: 250 }, () => '2026-01-01,4,3,0,,2');
    const before = `${CSV_HEADER}\n${existingRows.join('\n')}\n`;
    writeFileSync(out, before);
    const wrapper = join(root, 'collect-limited.mjs');
    writeFileSync(
      wrapper,
      `process.on('SIGXFSZ', () => {});\nawait import(${JSON.stringify(pathToFileURL(COLLECTOR).href)});\n`,
    );
    const result = spawnSync(
      'sh',
      ['-c', 'ulimit -f 8 && exec "$@"', 'sh', process.execPath, wrapper, '--out', out, '--date', '2026-12-16'],
      {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          NODE_ENV: 'test',
          OMC_TEST_FLOCK_AVAILABLE: '0',
          PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
        },
      },
    );
    expect(result.status, result.stderr).toBe(2);
    expect(readFileSync(out, 'utf8')).toBe(before);
    expect(readdirSync(dirname(out)).filter((name) => name.startsWith(`.${basename(out)}.tmp.`))).toEqual([]);
  });

  it('ranks github and custom-named remotes when selecting the default repository', () => {
    const workspace = join(root, 'ranking-workspace');
    const central = join(root, 'ranking-state');
    const configDir = join(root, 'ranking-config');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-ranking' }));
    const workspaceId = `ws-ranking-${createHash('sha256').update('ws-ranking').digest('hex').slice(0, 16)}`;
    const cases = [
      {
        name: 'github',
        remotes: [
          ['origin', 'https://github.com/example/alpha.git'],
          ['github', 'https://github.com/example/beta.git'],
        ],
        expected: 'github.com/example/beta',
      },
      {
        name: 'custom',
        remotes: [
          ['fork', 'https://github.com/example/custom.git'],
          ['origin', 'https://gitlab.com/example/ignored.git'],
        ],
        expected: 'github.com/example/custom',
      },
    ];
    for (const entry of cases) {
      const repo = join(workspace, entry.name);
      mkdirSync(repo, { recursive: true });
      expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
      for (const [name, url] of entry.remotes) {
        expect(spawnSync('git', ['-C', repo, 'remote', 'add', name, url]).status).toBe(0);
      }
      const argsLog = join(root, `ranking-${entry.name}.log`);
      const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...process.env,
          OMC_STATE_DIR: central,
          OMC_DISABLE_MULTIREPO: '',
          GH_CONFIG_DIR: configDir,
          GH_REPO: '',
          GH_HOST: '',
          GH_ARGS_LOG: argsLog,
          PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
        },
      });
      expect(result.status, result.stderr).toBe(0);
      const lines = readFileSync(argsLog, 'utf8').trimEnd().split('\n');
      expect(lines).toHaveLength(3);
      expect(lines.every((line) => line.includes(`--repo ${entry.expected}`))).toBe(true);
      const series = join(central, workspaceId, 'repo-health', idFromCanonical(entry.expected), 'metrics-timeseries.csv');
      expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    }
  });

  it('honors SCP-style GH_REPO overrides', () => {
    const workspace = join(root, 'gh-repo-scp-workspace');
    const central = join(root, 'gh-repo-scp-state');
    const repo = join(workspace, 'repo');
    const configDir = join(root, 'gh-repo-scp-config');
    mkdirSync(repo, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-gh-repo-scp' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/example/alpha.git']).status).toBe(0);
    const argsLog = join(root, 'gh-repo-scp.log');
    const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_CONFIG_DIR: configDir,
        GH_REPO: 'git@github.com:example/beta.git',
        GH_HOST: '',
        GH_ARGS_LOG: argsLog,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const lines = readFileSync(argsLog, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.includes('--repo github.com/example/beta'))).toBe(true);
    const workspaceId = `ws-gh-repo-scp-${createHash('sha256').update('ws-gh-repo-scp').digest('hex').slice(0, 16)}`;
    const series = join(central, workspaceId, 'repo-health', idFromCanonical('github.com/example/beta'), 'metrics-timeseries.csv');
    expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('reads port-qualified hosts from gh configuration', () => {
    const workspace = join(root, 'gh-config-port-workspace');
    const central = join(root, 'gh-config-port-state');
    const repo = join(workspace, 'repo');
    const configDir = join(root, 'gh-config-port-config');
    mkdirSync(repo, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'hosts.yml'), 'ghe.example.com:8443:\n    user: tester\n');
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-gh-config-port' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    const argsLog = join(root, 'gh-config-port.log');
    const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_CONFIG_DIR: configDir,
        GH_REPO: 'example/beta',
        GH_HOST: '',
        GH_ARGS_LOG: argsLog,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const lines = readFileSync(argsLog, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.includes('--repo ghe.example.com:8443/example/beta'))).toBe(true);
    const workspaceId = `ws-gh-config-port-${createHash('sha256').update('ws-gh-config-port').digest('hex').slice(0, 16)}`;
    const series = join(central, workspaceId, 'repo-health', idFromCanonical('ghe.example.com:8443/example/beta'), 'metrics-timeseries.csv');
    expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('exits 2 for invalid GH_REPO overrides and leaves existing CSV unchanged', () => {
    const cases = [
      { name: 'extra-url-path', value: 'https://github.com/example/beta/issues' },
      { name: 'malformed-scp', value: 'git@github.com:example/%ZZ.git' },
      { name: 'malformed-url-escape', value: 'https://github.com/example/%ZZ.git' },
      { name: 'dot-segment-url', value: 'https://github.com/ignored/../example/beta.git' },
    ];
    for (const entry of cases) {
      const out = join(root, `bad-gh-repo-${entry.name}.csv`);
      const argsLog = join(root, `bad-gh-repo-${entry.name}.log`);
      writeFileSync(out, 'OLD\n');
      const result = runCollector(okDir, ['--out', out, '--date', '2026-12-16'], {
        GH_REPO: entry.value,
        GH_HOST: '',
        GH_ARGS_LOG: argsLog,
      });
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/invalid GH_REPO/);
      expect(readFileSync(out, 'utf8')).toBe('OLD\n');
      expect(existsSync(argsLog)).toBe(false);
    }
  });

  it('discovers gh config hosts from Windows AppData when platform is win32', () => {
    const workspace = join(root, 'windows-config-workspace');
    const central = join(root, 'windows-config-state');
    const appData = join(root, 'windows-appdata');
    const configDir = join(appData, 'GitHub CLI');
    const repo = join(workspace, 'repo');
    mkdirSync(configDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(configDir, 'hosts.yml'), 'ghe.example.com:\n    user: tester\n');
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-windows-config' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    const wrapper = join(root, 'windows-config-run.mjs');
    writeFileSync(
      wrapper,
      `Object.defineProperty(process, 'platform', { value: 'win32' });\nawait import(${JSON.stringify(pathToFileURL(COLLECTOR).href)});\n`,
    );
    const winBin = join(root, 'windows-bin');
    mkdirSync(winBin, { recursive: true });
    writeFileSync(join(winBin, 'powershell'), '#!/bin/sh\necho 638000000000000000\n');
    chmodSync(join(winBin, 'powershell'), 0o755);
    const argsLog = join(root, 'windows-config.log');
    const result = spawnSync(process.execPath, [wrapper, '--date', '2026-12-16'], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_CONFIG_DIR: '',
        XDG_CONFIG_HOME: '',
        AppData: appData,
        GH_REPO: 'example/alpha',
        GH_HOST: '',
        GH_ARGS_LOG: argsLog,
        PATH: `${winBin}${delimiter}${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const lines = readFileSync(argsLog, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.includes('--repo ghe.example.com/example/alpha'))).toBe(true);
    const workspaceId = `ws-windows-config-${createHash('sha256').update('ws-windows-config').digest('hex').slice(0, 16)}`;
    const series = join(central, workspaceId, 'repo-health', idFromCanonical('ghe.example.com/example/alpha'), 'metrics-timeseries.csv');
    expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('exits 2 without querying gh for malformed arguments', () => {
    const cases = [
      { extraArgs: ['--date'], diagnostic: /missing value for --date/ },
      { extraArgs: ['--unknown', 'value'], diagnostic: /unknown argument: --unknown/ },
    ];
    for (const [index, entry] of cases.entries()) {
      const out = join(root, `bad-args-${index}.csv`);
      const argsLog = join(root, `bad-args-${index}.log`);
      writeFileSync(out, 'OLD\n');
      const result = runCollector(okDir, ['--out', out, ...entry.extraArgs], { GH_ARGS_LOG: argsLog });
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(entry.diagnostic);
      expect(readFileSync(out, 'utf8')).toBe('OLD\n');
      expect(existsSync(argsLog)).toBe(false);
    }
  });

  it('recognizes inline host mappings in gh configuration', () => {
    const workspace = join(root, 'gh-inline-config-workspace');
    const central = join(root, 'gh-inline-config-state');
    const repo = join(workspace, 'repo');
    const configDir = join(root, 'gh-inline-config');
    mkdirSync(repo, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'hosts.yml'), 'ghe.example.com: {user: tester, oauth_token: token}\n');
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-inline-config' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/example/origin.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'upstream', 'https://ghe.example.com/example/upstream.git']).status).toBe(0);
    const argsLog = join(root, 'gh-inline-config.log');
    const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_CONFIG_DIR: configDir,
        GH_REPO: '',
        GH_HOST: '',
        GH_ARGS_LOG: argsLog,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const lines = readFileSync(argsLog, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.includes('--repo ghe.example.com/example/upstream'))).toBe(true);
    const workspaceId = `ws-inline-config-${createHash('sha256').update('ws-inline-config').digest('hex').slice(0, 16)}`;
    const series = join(central, workspaceId, 'repo-health', idFromCanonical('ghe.example.com/example/upstream'), 'metrics-timeseries.csv');
    expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('discovers gh config hosts from the default HOME path', () => {
    const workspace = join(root, 'home-config-workspace');
    const central = join(root, 'home-config-state');
    const home = join(root, 'home-config');
    const configDir = join(home, '.config', 'gh');
    const repo = join(workspace, 'repo');
    mkdirSync(configDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(configDir, 'hosts.yml'), 'ghe.example.com:\n    user: tester\n');
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-home-config' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/example/origin.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'upstream', 'https://ghe.example.com/example/upstream.git']).status).toBe(0);
    const argsLog = join(root, 'home-config.log');
    const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: home,
        GH_CONFIG_DIR: '',
        XDG_CONFIG_HOME: '',
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_REPO: '',
        GH_HOST: '',
        GH_ARGS_LOG: argsLog,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const lines = readFileSync(argsLog, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.includes('--repo ghe.example.com/example/upstream'))).toBe(true);
    const workspaceId = `ws-home-config-${createHash('sha256').update('ws-home-config').digest('hex').slice(0, 16)}`;
    const series = join(central, workspaceId, 'repo-health', idFromCanonical('ghe.example.com/example/upstream'), 'metrics-timeseries.csv');
    expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('decodes percent-encoded remote paths before selection', () => {
    const configDir = join(root, 'percent-remote-config');
    mkdirSync(configDir, { recursive: true });
    const cases = [
      { name: 'https', remote: 'https://github.com/%65xample/beta.git', date: '2026-12-16' },
      { name: 'scp', remote: 'git@github.com:%65xample/beta.git', date: '2026-12-17' },
    ];
    for (const entry of cases) {
      const workspace = join(root, `percent-remote-${entry.name}`);
      const central = join(root, `percent-remote-state-${entry.name}`);
      const repo = join(workspace, 'repo');
      const markerId = `ws-percent-${entry.name}`;
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: markerId }));
      expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
      expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/example/origin.git']).status).toBe(0);
      expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'upstream', entry.remote]).status).toBe(0);
      const argsLog = join(root, `percent-${entry.name}.log`);
      const result = spawnSync(process.execPath, [COLLECTOR, '--date', entry.date], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...process.env,
          OMC_STATE_DIR: central,
          OMC_DISABLE_MULTIREPO: '',
          GH_CONFIG_DIR: configDir,
          GH_REPO: '',
          GH_HOST: '',
          GH_ARGS_LOG: argsLog,
          PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
        },
      });
      expect(result.status, result.stderr).toBe(0);
      const lines = readFileSync(argsLog, 'utf8').trimEnd().split('\n');
      expect(lines).toHaveLength(3);
      expect(lines.every((line) => line.includes('--repo github.com/example/beta'))).toBe(true);
      const workspaceId = `${markerId}-${createHash('sha256').update(markerId).digest('hex').slice(0, 16)}`;
      const series = join(central, workspaceId, 'repo-health', idFromCanonical('github.com/example/beta'), 'metrics-timeseries.csv');
      expect(readRows(series)).toEqual([CSV_HEADER, `${entry.date},4,3,0,,2`]);
    }
  });

  it('pins and namespaces repositories from bare clones', () => {
    const home = join(root, 'bare-home');
    const configDir = join(root, 'bare-config');
    const workspace = join(root, 'bare-workspace');
    const repoA = join(workspace, 'alpha.git');
    const repoB = join(workspace, 'beta.git');
    mkdirSync(home, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    expect(spawnSync('git', ['init', '--bare', '-q', repoA]).status).toBe(0);
    expect(spawnSync('git', ['init', '--bare', '-q', repoB]).status).toBe(0);
    expect(spawnSync('git', ['-C', repoA, 'remote', 'add', 'origin', 'https://github.com/example/alpha.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repoB, 'remote', 'add', 'origin', 'https://github.com/example/beta.git']).status).toBe(0);
    const run = (repo: string, argsLog: string) => spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: home,
        OMC_STATE_DIR: '',
        OMC_DISABLE_MULTIREPO: '',
        GH_CONFIG_DIR: configDir,
        GH_REPO: '',
        GH_HOST: '',
        GH_ARGS_LOG: argsLog,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    const firstLog = join(root, 'bare-alpha.log');
    const secondLog = join(root, 'bare-beta.log');
    const first = run(repoA, firstLog);
    const second = run(repoB, secondLog);
    expect(first.status, first.stderr).toBe(0);
    expect(second.status, second.stderr).toBe(0);
    for (const [log, expected] of [[firstLog, 'github.com/example/alpha'], [secondLog, 'github.com/example/beta']] as const) {
      const lines = readFileSync(log, 'utf8').trimEnd().split('\n');
      expect(lines).toHaveLength(3);
      expect(lines.every((line) => line.includes(`--repo ${expected}`))).toBe(true);
    }
    const seriesA = join(home, '.omc', 'repo-health', idFromCanonical('github.com/example/alpha'), 'metrics-timeseries.csv');
    const seriesB = join(home, '.omc', 'repo-health', idFromCanonical('github.com/example/beta'), 'metrics-timeseries.csv');
    expect(readRows(seriesA)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(readRows(seriesB)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(seriesA).not.toBe(seriesB);
  });

  it('keeps sibling repositories separate in a shared workspace state root', () => {
    const workspace = join(root, 'workspace');
    const central = join(root, 'central-state');
    const repoA = join(workspace, 'repo-a');
    const repoB = join(workspace, 'repo-b');
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws' }));
    expect(spawnSync('git', ['init', '-q', repoA]).status).toBe(0);
    expect(spawnSync('git', ['init', '-q', repoB]).status).toBe(0);
    const run = (repo: string) => spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    const first = run(repoA);
    const second = run(repoB);
    expect(first.status, first.stderr).toBe(0);
    expect(second.status, second.stderr).toBe(0);
    const workspaceId = `ws-${createHash('sha256').update('ws').digest('hex').slice(0, 16)}`;
    const seriesA = join(central, workspaceId, 'repo-health', repositoryId(repoA), 'metrics-timeseries.csv');
    const seriesB = join(central, workspaceId, 'repo-health', repositoryId(repoB), 'metrics-timeseries.csv');
    expect(readRows(seriesA)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(readRows(seriesB)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(seriesA).not.toBe(seriesB);
  });

  it('defaults to the local date when --date is omitted', () => {
    const out = join(root, 'default-date.csv');
    const argsLog = join(root, 'default-date.log');
    const wrapper = join(root, 'fixed-clock.mjs');
    writeFileSync(
      wrapper,
      `const RealDate = Date;\nclass FixedDate extends RealDate {\n  constructor(...args) {\n    if (args.length === 0) super('2026-12-16T12:00:00Z');\n    else super(...args);\n  }\n  static now() { return new RealDate('2026-12-16T12:00:00Z').getTime(); }\n}\nglobalThis.Date = FixedDate;\nawait import(${JSON.stringify(pathToFileURL(COLLECTOR).href)});\n`,
    );
    const result = spawnSync(process.execPath, [wrapper, '--out', out], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        TZ: 'UTC',
        GH_ARGS_LOG: argsLog,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    const lines = readFileSync(argsLog, 'utf8').split('\n');
    expect(lines.find((line) => line.startsWith('pr list ') && line.includes('--state merged')))
      .toContain('--search merged:2026-12-10..2026-12-16');
  });

  it('exits 2 for malformed dates and invalid timestamps without querying gh', () => {
    for (const date of ['2026/12/16', '2026-13-01']) {
      const tag = date.replace(/\W/g, '-');
      const out = join(root, `bad-date-${tag}.csv`);
      const argsLog = join(root, `bad-date-${tag}.log`);
      writeFileSync(out, 'OLD\n');
      const result = runCollector(okDir, ['--out', out, '--date', date], { GH_ARGS_LOG: argsLog });
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/invalid --date/);
      expect(readFileSync(out, 'utf8')).toBe('OLD\n');
      expect(existsSync(argsLog)).toBe(false);
    }
  });

  it('exits 2 and writes nothing for an impossible date', () => {
    const out = join(root, 'bad-date.csv');
    const result = runCollector(okDir, ['--out', out, '--date', '2026-02-30']);
    expect(result.status).toBe(2);
    expect(existsSync(out)).toBe(false);
  });
});
