import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  COLLECTOR,
  CSV_HEADER,
  THREE_OPEN_PRS,
  idFromCanonical,
  readRows,
  writeFakeGh,
} from './helpers/repo-health-fixtures.js';

describe.skipIf(process.platform === 'win32')('repo-health remote protocol and config falls', () => {
  let root: string;
  let okDir: string;
  const inheritedGhEnv: Record<string, string | undefined> = {};

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-repo-health-remote-'));
    for (const key of ['GH_REPO', 'GH_HOST', 'GH_CONFIG_DIR']) inheritedGhEnv[key] = process.env[key];
    delete process.env.GH_REPO;
    delete process.env.GH_HOST;
    const isolatedConfig = join(root, 'empty-gh-config');
    mkdirSync(isolatedConfig, { recursive: true });
    process.env.GH_CONFIG_DIR = isolatedConfig;
    okDir = join(root, 'gh-open');
    writeFakeGh(okDir, { open: THREE_OPEN_PRS, merged: [] });
  });

  afterAll(() => {
    for (const key of ['GH_REPO', 'GH_HOST', 'GH_CONFIG_DIR']) {
      const value = inheritedGhEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('accepts gh-supported remote schemes and ignores unknown ones', () => {
    const configDir = join(root, 'scheme-config');
    mkdirSync(configDir, { recursive: true });
    const cases = [
      { name: 'http', upstream: 'http://github.com/example/beta.git', expected: 'github.com/example/beta' },
      { name: 'https', upstream: 'https://github.com/example/beta.git', expected: 'github.com/example/beta' },
      { name: 'git', upstream: 'git://github.com/example/beta.git', expected: 'github.com/example/beta' },
      { name: 'ssh', upstream: 'ssh://git@github.com/example/beta.git', expected: 'github.com/example/beta' },
      { name: 'git-ssh', upstream: 'git+ssh://git@github.com/example/beta.git', expected: 'github.com/example/beta' },
      { name: 'git-https', upstream: 'git+https://github.com/example/beta.git', expected: 'github.com/example/beta' },
      { name: 'unknown', upstream: 'ssh+git://github.com/example/beta.git', expected: 'github.com/example/alpha' },
    ];
    for (const entry of cases) {
      const workspace = join(root, `scheme-workspace-${entry.name}`);
      const central = join(root, `scheme-state-${entry.name}`);
      const repo = join(workspace, 'repo');
      const markerId = `ws-scheme-${entry.name}`;
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: markerId }));
      expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
      expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/example/alpha.git']).status).toBe(0);
      expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'upstream', entry.upstream]).status).toBe(0);
      const argsLog = join(root, `scheme-${entry.name}.log`);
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
      const workspaceId = `${markerId}-${createHash('sha256').update(markerId).digest('hex').slice(0, 16)}`;
      const series = join(central, workspaceId, 'repo-health', idFromCanonical(entry.expected), 'metrics-timeseries.csv');
      expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    }
  });

  it('falls back when hosts.yml cannot be read', () => {
    const workspace = join(root, 'unreadable-config-workspace');
    const central = join(root, 'unreadable-config-state');
    const configDir = join(root, 'unreadable-config');
    const repo = join(workspace, 'repo');
    mkdirSync(repo, { recursive: true });
    mkdirSync(join(configDir, 'hosts.yml'), { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-unreadable-config' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/example/alpha.git']).status).toBe(0);
    const argsLog = join(root, 'unreadable-config.log');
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
    expect(lines.every((line) => line.includes('--repo github.com/example/alpha'))).toBe(true);
    const workspaceId = `ws-unreadable-config-${createHash('sha256').update('ws-unreadable-config').digest('hex').slice(0, 16)}`;
    const series = join(central, workspaceId, 'repo-health', idFromCanonical('github.com/example/alpha'), 'metrics-timeseries.csv');
    expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });
});
