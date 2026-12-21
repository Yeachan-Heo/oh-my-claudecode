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
  repositoryId,
  writeFakeGh,
} from './helpers/repo-health-fixtures.js';

describe.skipIf(process.platform === 'win32')('repo-health collector identity', () => {
  let root: string;
  let okDir: string;
  const inheritedGhEnv: Record<string, string | undefined> = {};

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-repo-health-identity-'));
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

  it('keeps remote-backed checkouts and their linked worktrees on one series and other repositories separate', () => {
    const workspace = join(root, 'worktree-workspace');
    const central = join(root, 'worktree-state');
    const repoA = join(workspace, 'alpha');
    const repoB = join(workspace, 'beta');
    const worktree = join(workspace, 'alpha-worktree');
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-wt' }));
    expect(spawnSync('git', ['init', '-q', repoA]).status).toBe(0);
    expect(spawnSync('git', ['init', '-q', repoB]).status).toBe(0);
    expect(spawnSync('git', ['-C', repoA, 'remote', 'add', 'origin', 'https://github.com/example/alpha.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repoB, 'remote', 'add', 'origin', 'https://github.com/example/beta.git']).status).toBe(0);
    writeFileSync(join(repoA, 'README.md'), 'alpha\n');
    expect(spawnSync('git', ['-C', repoA, 'add', 'README.md']).status).toBe(0);
    expect(spawnSync('git', ['-C', repoA, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init']).status).toBe(0);
    expect(spawnSync('git', ['-C', repoA, 'worktree', 'add', '-q', '-b', 'wt', worktree]).status).toBe(0);
    const run = (repo: string, date: string) => spawnSync(process.execPath, [COLLECTOR, '--date', date], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    const checkout = run(repoA, '2026-12-16');
    const linked = run(worktree, '2026-12-17');
    const other = run(repoB, '2026-12-16');
    expect(checkout.status, checkout.stderr).toBe(0);
    expect(linked.status, linked.stderr).toBe(0);
    expect(other.status, other.stderr).toBe(0);
    const workspaceId = `ws-wt-${createHash('sha256').update('ws-wt').digest('hex').slice(0, 16)}`;
    const seriesA = join(central, workspaceId, 'repo-health', repositoryId(repoA), 'metrics-timeseries.csv');
    const seriesB = join(central, workspaceId, 'repo-health', repositoryId(repoB), 'metrics-timeseries.csv');
    expect(readRows(seriesA)).toEqual([
      CSV_HEADER,
      '2026-12-16,4,3,0,,2',
      '2026-12-17,4,3,0,,2',
    ]);
    expect(readRows(seriesB)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(seriesB).not.toBe(seriesA);
  });

  it('namespaces the default series by the effective GH_REPO repository', () => {
    const workspace = join(root, 'gh-repo-workspace');
    const central = join(root, 'gh-repo-state');
    const repo = join(workspace, 'local-alpha');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-gh' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/example/alpha.git']).status).toBe(0);
    const run = (ghRepo: string, date: string) => spawnSync(process.execPath, [COLLECTOR, '--date', date], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_REPO: ghRepo,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    const alpha = run('example/alpha', '2026-12-16');
    const beta = run('example/beta', '2026-12-17');
    expect(alpha.status, alpha.stderr).toBe(0);
    expect(beta.status, beta.stderr).toBe(0);
    const workspaceId = `ws-gh-${createHash('sha256').update('ws-gh').digest('hex').slice(0, 16)}`;
    const alphaId = repositoryId(repo, 'example/alpha');
    const betaId = repositoryId(repo, 'example/beta');
    expect(betaId).not.toBe(alphaId);
    const alphaSeries = join(central, workspaceId, 'repo-health', alphaId, 'metrics-timeseries.csv');
    const betaSeries = join(central, workspaceId, 'repo-health', betaId, 'metrics-timeseries.csv');
    expect(readRows(alphaSeries)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(readRows(betaSeries)).toEqual([CSV_HEADER, '2026-12-17,4,3,0,,2']);
  });

  it('shares a series across HTTPS, SSH, and host-alias remotes and separates different hosts', () => {
    const workspace = join(root, 'identity-workspace');
    const central = join(root, 'identity-state');
    const configDir = join(root, 'identity-config');
    const httpsRepo = join(workspace, 'https-repo');
    const sshRepo = join(workspace, 'ssh-repo');
    const aliasRepo = join(workspace, 'alias-repo');
    const gheRepo = join(workspace, 'ghe-repo');
    for (const repo of [httpsRepo, sshRepo, aliasRepo, gheRepo]) mkdirSync(repo, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'hosts.yml'), 'github.com:\n    user: tester\nghe.example.com:\n    user: tester\n');
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-ident' }));
    for (const repo of [httpsRepo, sshRepo, aliasRepo, gheRepo]) {
      expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    }
    expect(spawnSync('git', ['-C', httpsRepo, 'remote', 'add', 'origin', 'https://github.com/example/alpha.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', sshRepo, 'remote', 'add', 'origin', 'git@github.com:example/alpha.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', aliasRepo, 'remote', 'add', 'origin', 'ssh://git@ssh.github.com:443/example/alpha.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', gheRepo, 'remote', 'add', 'origin', 'git@ghe.example.com:example/alpha.git']).status).toBe(0);
    const run = (repo: string, date: string) => spawnSync(process.execPath, [COLLECTOR, '--date', date], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_CONFIG_DIR: configDir,
        GH_REPO: '',
        GH_HOST: '',
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    const https = run(httpsRepo, '2026-12-16');
    const ssh = run(sshRepo, '2026-12-17');
    const alias = run(aliasRepo, '2026-12-19');
    const ghe = run(gheRepo, '2026-12-18');
    expect(https.status, https.stderr).toBe(0);
    expect(ssh.status, ssh.stderr).toBe(0);
    expect(alias.status, alias.stderr).toBe(0);
    expect(ghe.status, ghe.stderr).toBe(0);
    const workspaceId = `ws-ident-${createHash('sha256').update('ws-ident').digest('hex').slice(0, 16)}`;
    const githubId = idFromCanonical('github.com/example/alpha');
    const gheId = idFromCanonical('ghe.example.com/example/alpha');
    expect(githubId).not.toBe(gheId);
    const githubSeries = join(central, workspaceId, 'repo-health', githubId, 'metrics-timeseries.csv');
    const gheSeries = join(central, workspaceId, 'repo-health', gheId, 'metrics-timeseries.csv');
    expect(readRows(githubSeries)).toEqual([
      CSV_HEADER,
      '2026-12-16,4,3,0,,2',
      '2026-12-17,4,3,0,,2',
      '2026-12-19,4,3,0,,2',
    ]);
    expect(readRows(gheSeries)).toEqual([CSV_HEADER, '2026-12-18,4,3,0,,2']);
  });

  it('separates host-qualified GH_REPO and non-default GH_HOST identities', () => {
    const workspace = join(root, 'gh-host-workspace');
    const central = join(root, 'gh-host-state');
    const repo = join(workspace, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-hosts' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    const run = (ghRepo: string, ghHost: string, date: string) => spawnSync(process.execPath, [COLLECTOR, '--date', date], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_REPO: ghRepo,
        GH_HOST: ghHost,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    const hostRepo = run('ghe.example.com/example/gamma', '', '2026-12-16');
    const customHost = run('example/delta', 'ghe.example.com', '2026-12-17');
    const githubHost = run('example/delta', 'github.com', '2026-12-18');
    expect(hostRepo.status, hostRepo.stderr).toBe(0);
    expect(customHost.status, customHost.stderr).toBe(0);
    expect(githubHost.status, githubHost.stderr).toBe(0);
    const workspaceId = `ws-hosts-${createHash('sha256').update('ws-hosts').digest('hex').slice(0, 16)}`;
    const ids = [
      repositoryId(repo, 'ghe.example.com/example/gamma'),
      repositoryId(repo, 'example/delta', 'ghe.example.com'),
      repositoryId(repo, 'example/delta', 'github.com'),
    ];
    expect(new Set(ids).size).toBe(3);
    const expectedRows = [
      '2026-12-16,4,3,0,,2',
      '2026-12-17,4,3,0,,2',
      '2026-12-18,4,3,0,,2',
    ];
    ids.forEach((id, index) => {
      const series = join(central, workspaceId, 'repo-health', id, 'metrics-timeseries.csv');
      expect(readRows(series)).toEqual([CSV_HEADER, expectedRows[index]]);
    });
  });

  it('honors gh repo set-default for both the series and all three queries', () => {
    const workspace = join(root, 'gh-selected-workspace');
    const central = join(root, 'gh-selected-state');
    const repo = join(workspace, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-selected' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/example/origin.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'upstream', 'https://github.com/example/upstream.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'config', 'remote.upstream.gh-resolved', 'base']).status).toBe(0);
    const run = (date: string, argsLog: string) => spawnSync(process.execPath, [COLLECTOR, '--date', date], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_REPO: '',
        GH_HOST: '',
        GH_ARGS_LOG: argsLog,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    const upstreamLog = join(root, 'gh-selected-upstream.log');
    const first = run('2026-12-16', upstreamLog);
    expect(first.status, first.stderr).toBe(0);
    const upstreamLines = readFileSync(upstreamLog, 'utf8').trimEnd().split('\n');
    expect(upstreamLines).toHaveLength(3);
    expect(upstreamLines.every((line) => line.includes('--repo github.com/example/upstream'))).toBe(true);
    const workspaceId = `ws-selected-${createHash('sha256').update('ws-selected').digest('hex').slice(0, 16)}`;
    const upstreamSeries = join(
      central, workspaceId, 'repo-health', idFromCanonical('github.com/example/upstream'), 'metrics-timeseries.csv',
    );
    expect(readRows(upstreamSeries)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(spawnSync('git', ['-C', repo, 'config', '--unset', 'remote.upstream.gh-resolved']).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'config', 'remote.origin.gh-resolved', 'base']).status).toBe(0);
    const originLog = join(root, 'gh-selected-origin.log');
    const second = run('2026-12-17', originLog);
    expect(second.status, second.stderr).toBe(0);
    const originLines = readFileSync(originLog, 'utf8').trimEnd().split('\n');
    expect(originLines).toHaveLength(3);
    expect(originLines.every((line) => line.includes('--repo github.com/example/origin'))).toBe(true);
    const originSeries = join(
      central, workspaceId, 'repo-health', idFromCanonical('github.com/example/origin'), 'metrics-timeseries.csv',
    );
    expect(readRows(originSeries)).toEqual([CSV_HEADER, '2026-12-17,4,3,0,,2']);
    expect(originSeries).not.toBe(upstreamSeries);
  });

  it('honors non-base gh-resolved selections and falls back for invalid values', () => {
    const workspace = join(root, 'gh-resolved-owner-workspace');
    const central = join(root, 'gh-resolved-owner-state');
    const repo = join(workspace, 'repo');
    const configDir = join(root, 'gh-resolved-owner-config');
    mkdirSync(repo, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'hosts.yml'), 'github.com:\n    user: tester\n');
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-resolved-owner' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/example/origin.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'upstream', 'https://github.com/example/upstream.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'config', 'remote.upstream.gh-resolved', 'example/other']).status).toBe(0);
    const run = (date: string, argsLog: string) => spawnSync(process.execPath, [COLLECTOR, '--date', date], {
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
    const otherLog = join(root, 'gh-resolved-other.log');
    const first = run('2026-12-16', otherLog);
    expect(first.status, first.stderr).toBe(0);
    const otherLines = readFileSync(otherLog, 'utf8').trimEnd().split('\n');
    expect(otherLines).toHaveLength(3);
    expect(otherLines.every((line) => line.includes('--repo github.com/example/other'))).toBe(true);
    const workspaceId = `ws-resolved-owner-${createHash('sha256').update('ws-resolved-owner').digest('hex').slice(0, 16)}`;
    const otherSeries = join(central, workspaceId, 'repo-health', idFromCanonical('github.com/example/other'), 'metrics-timeseries.csv');
    expect(readRows(otherSeries)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(spawnSync('git', ['-C', repo, 'config', 'remote.upstream.gh-resolved', 'invalid']).status).toBe(0);
    const upstreamLog = join(root, 'gh-resolved-invalid.log');
    const second = run('2026-12-17', upstreamLog);
    expect(second.status, second.stderr).toBe(0);
    const upstreamLines = readFileSync(upstreamLog, 'utf8').trimEnd().split('\n');
    expect(upstreamLines).toHaveLength(3);
    expect(upstreamLines.every((line) => line.includes('--repo github.com/example/upstream'))).toBe(true);
    const upstreamSeries = join(central, workspaceId, 'repo-health', idFromCanonical('github.com/example/upstream'), 'metrics-timeseries.csv');
    expect(readRows(upstreamSeries)).toEqual([CSV_HEADER, '2026-12-17,4,3,0,,2']);
    expect(upstreamSeries).not.toBe(otherSeries);
  });

  it('uses the sole configured gh host for hostless GH_REPO values', () => {
    const workspace = join(root, 'gh-enterprise-host-workspace');
    const central = join(root, 'gh-enterprise-host-state');
    const repo = join(workspace, 'repo');
    const xdgConfig = join(root, 'gh-enterprise-host-xdg');
    const configDir = join(xdgConfig, 'gh');
    mkdirSync(repo, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'hosts.yml'), 'ghe.example.com:\n    user: tester\n');
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-enterprise-host' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    const argsLog = join(root, 'gh-enterprise-host.log');
    const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_CONFIG_DIR: '',
        XDG_CONFIG_HOME: xdgConfig,
        GH_REPO: 'example/alpha',
        GH_HOST: '',
        GH_ARGS_LOG: argsLog,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const lines = readFileSync(argsLog, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.includes('--repo ghe.example.com/example/alpha'))).toBe(true);
    const workspaceId = `ws-enterprise-host-${createHash('sha256').update('ws-enterprise-host').digest('hex').slice(0, 16)}`;
    const series = join(central, workspaceId, 'repo-health', idFromCanonical('ghe.example.com/example/alpha'), 'metrics-timeseries.csv');
    expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('filters remotes on unrecognized hosts before ranking', () => {
    const workspace = join(root, 'gh-known-host-workspace');
    const central = join(root, 'gh-known-host-state');
    const repo = join(workspace, 'repo');
    const configDir = join(root, 'gh-known-host-config');
    mkdirSync(repo, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'hosts.yml'), 'github.com:\n    user: tester\nghe.example.com:\n    user: tester\n');
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-known-host' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/example/origin.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'upstream', 'https://gitlab.com/example/upstream.git']).status).toBe(0);
    const argsLog = join(root, 'gh-known-host.log');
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
    expect(lines.every((line) => line.includes('--repo github.com/example/origin'))).toBe(true);
    const workspaceId = `ws-known-host-${createHash('sha256').update('ws-known-host').digest('hex').slice(0, 16)}`;
    const series = join(central, workspaceId, 'repo-health', idFromCanonical('github.com/example/origin'), 'metrics-timeseries.csv');
    expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('filters remotes by explicit GH_HOST when GH_REPO is unset', () => {
    const workspace = join(root, 'gh-explicit-host-workspace');
    const central = join(root, 'gh-explicit-host-state');
    const repo = join(workspace, 'repo');
    const configDir = join(root, 'gh-explicit-host-config');
    mkdirSync(repo, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'hosts.yml'), 'github.com:\n    user: tester\nghe.example.com:\n    user: tester\n');
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-explicit-host' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://ghe.example.com/example/private.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'upstream', 'https://github.com/example/public.git']).status).toBe(0);
    const argsLog = join(root, 'gh-explicit-host.log');
    const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_CONFIG_DIR: configDir,
        GH_REPO: '',
        GH_HOST: 'ghe.example.com',
        GH_ARGS_LOG: argsLog,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const lines = readFileSync(argsLog, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.includes('--repo ghe.example.com/example/private'))).toBe(true);
    const workspaceId = `ws-explicit-host-${createHash('sha256').update('ws-explicit-host').digest('hex').slice(0, 16)}`;
    const series = join(central, workspaceId, 'repo-health', idFromCanonical('ghe.example.com/example/private'), 'metrics-timeseries.csv');
    expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('prefers a sole configured gh host and falls back when it has no matching remote', () => {
    const workspace = join(root, 'gh-preferred-host-workspace');
    const central = join(root, 'gh-preferred-host-state');
    const preferred = join(workspace, 'preferred');
    const fallback = join(workspace, 'fallback');
    const configDir = join(root, 'gh-preferred-host-config');
    mkdirSync(preferred, { recursive: true });
    mkdirSync(fallback, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'hosts.yml'), 'ghe.example.com:\n    user: tester\n');
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-preferred-host' }));
    expect(spawnSync('git', ['init', '-q', preferred]).status).toBe(0);
    expect(spawnSync('git', ['init', '-q', fallback]).status).toBe(0);
    expect(spawnSync('git', ['-C', preferred, 'remote', 'add', 'origin', 'https://ghe.example.com/example/private.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', preferred, 'remote', 'add', 'upstream', 'https://github.com/example/public.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', fallback, 'remote', 'add', 'origin', 'https://github.com/example/fallback.git']).status).toBe(0);
    const run = (repo: string, date: string, argsLog: string) => spawnSync(process.execPath, [COLLECTOR, '--date', date], {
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
    const preferredLog = join(root, 'gh-preferred-host.log');
    const first = run(preferred, '2026-12-16', preferredLog);
    expect(first.status, first.stderr).toBe(0);
    const preferredLines = readFileSync(preferredLog, 'utf8').trimEnd().split('\n');
    expect(preferredLines).toHaveLength(3);
    expect(preferredLines.every((line) => line.includes('--repo ghe.example.com/example/private'))).toBe(true);
    const fallbackLog = join(root, 'gh-fallback-host.log');
    const second = run(fallback, '2026-12-17', fallbackLog);
    expect(second.status, second.stderr).toBe(0);
    const fallbackLines = readFileSync(fallbackLog, 'utf8').trimEnd().split('\n');
    expect(fallbackLines).toHaveLength(3);
    expect(fallbackLines.every((line) => line.includes('--repo github.com/example/fallback'))).toBe(true);
    const workspaceId = `ws-preferred-host-${createHash('sha256').update('ws-preferred-host').digest('hex').slice(0, 16)}`;
    const preferredSeries = join(central, workspaceId, 'repo-health', idFromCanonical('ghe.example.com/example/private'), 'metrics-timeseries.csv');
    const fallbackSeries = join(central, workspaceId, 'repo-health', idFromCanonical('github.com/example/fallback'), 'metrics-timeseries.csv');
    expect(readRows(preferredSeries)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(readRows(fallbackSeries)).toEqual([CSV_HEADER, '2026-12-17,4,3,0,,2']);
  });

  it('normalizes GHE tenant hosts and prefixed aliases into one series', () => {
    const workspace = join(root, 'ghe-tenant-workspace');
    const central = join(root, 'ghe-tenant-state');
    const repoBase = join(workspace, 'base');
    const repoAlias = join(workspace, 'alias');
    const repoOther = join(workspace, 'other');
    const configDir = join(root, 'ghe-tenant-config');
    mkdirSync(repoBase, { recursive: true });
    mkdirSync(repoAlias, { recursive: true });
    mkdirSync(repoOther, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'hosts.yml'), 'tenant.ghe.com:\n    user: tester\nother.ghe.com:\n    user: tester\n');
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-ghe-tenant' }));
    for (const repo of [repoBase, repoAlias, repoOther]) {
      expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    }
    expect(spawnSync('git', ['-C', repoBase, 'remote', 'add', 'origin', 'https://tenant.ghe.com/example/alpha.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repoAlias, 'remote', 'add', 'origin', 'https://api.tenant.ghe.com/example/alpha.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repoOther, 'remote', 'add', 'origin', 'https://other.ghe.com/example/alpha.git']).status).toBe(0);
    const run = (repo: string, date: string) => spawnSync(process.execPath, [COLLECTOR, '--date', date], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_CONFIG_DIR: configDir,
        GH_REPO: '',
        GH_HOST: '',
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    const base = run(repoBase, '2026-12-16');
    const alias = run(repoAlias, '2026-12-17');
    const other = run(repoOther, '2026-12-18');
    expect(base.status, base.stderr).toBe(0);
    expect(alias.status, alias.stderr).toBe(0);
    expect(other.status, other.stderr).toBe(0);
    const workspaceId = `ws-ghe-tenant-${createHash('sha256').update('ws-ghe-tenant').digest('hex').slice(0, 16)}`;
    const tenantSeries = join(central, workspaceId, 'repo-health', idFromCanonical('tenant.ghe.com/example/alpha'), 'metrics-timeseries.csv');
    const otherSeries = join(central, workspaceId, 'repo-health', idFromCanonical('other.ghe.com/example/alpha'), 'metrics-timeseries.csv');
    expect(readRows(tenantSeries)).toEqual([
      CSV_HEADER,
      '2026-12-16,4,3,0,,2',
      '2026-12-17,4,3,0,,2',
    ]);
    expect(readRows(otherSeries)).toEqual([CSV_HEADER, '2026-12-18,4,3,0,,2']);
  });

  it('normalizes github.localhost aliases into one series', () => {
    const workspace = join(root, 'gh-localhost-workspace');
    const central = join(root, 'gh-localhost-state');
    const repoBase = join(workspace, 'base');
    const repoAlias = join(workspace, 'alias');
    const configDir = join(root, 'gh-localhost-config');
    mkdirSync(repoBase, { recursive: true });
    mkdirSync(repoAlias, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'hosts.yml'), 'github.localhost:\n    user: tester\n');
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-localhost' }));
    expect(spawnSync('git', ['init', '-q', repoBase]).status).toBe(0);
    expect(spawnSync('git', ['init', '-q', repoAlias]).status).toBe(0);
    expect(spawnSync('git', ['-C', repoBase, 'remote', 'add', 'origin', 'https://github.localhost/example/alpha.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repoAlias, 'remote', 'add', 'origin', 'https://api.github.localhost/example/alpha.git']).status).toBe(0);
    const run = (repo: string, date: string) => spawnSync(process.execPath, [COLLECTOR, '--date', date], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_CONFIG_DIR: configDir,
        GH_REPO: '',
        GH_HOST: '',
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    const base = run(repoBase, '2026-12-16');
    const alias = run(repoAlias, '2026-12-17');
    expect(base.status, base.stderr).toBe(0);
    expect(alias.status, alias.stderr).toBe(0);
    const workspaceId = `ws-localhost-${createHash('sha256').update('ws-localhost').digest('hex').slice(0, 16)}`;
    const series = join(central, workspaceId, 'repo-health', idFromCanonical('github.localhost/example/alpha'), 'metrics-timeseries.csv');
    expect(readRows(series)).toEqual([
      CSV_HEADER,
      '2026-12-16,4,3,0,,2',
      '2026-12-17,4,3,0,,2',
    ]);
  });

  it('accepts scp-like remotes without an explicit SSH user', () => {
    const workspace = join(root, 'gh-scp-userless-workspace');
    const central = join(root, 'gh-scp-userless-state');
    const repo = join(workspace, 'repo');
    const configDir = join(root, 'gh-scp-userless-config');
    mkdirSync(repo, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-scp-userless' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'github.com:example/alpha.git']).status).toBe(0);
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
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const workspaceId = `ws-scp-userless-${createHash('sha256').update('ws-scp-userless').digest('hex').slice(0, 16)}`;
    const series = join(central, workspaceId, 'repo-health', idFromCanonical('github.com/example/alpha'), 'metrics-timeseries.csv');
    expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('does not treat filesystem remotes as GitHub repositories', () => {
    const workspace = join(root, 'local-remote-workspace');
    const central = join(root, 'local-remote-state');
    const repo = join(workspace, 'repo');
    const configDir = join(root, 'local-remote-config');
    const localOrigin = join(workspace, 'local-origin');
    mkdirSync(repo, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-local-remote' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', localOrigin]).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'upstream', `file://${join(workspace, 'file-origin')}`]).status).toBe(0);
    const argsLog = join(root, 'local-remote.log');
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
    expect(lines.every((line) => !line.includes('--repo'))).toBe(true);
    const workspaceId = `ws-local-remote-${createHash('sha256').update('ws-local-remote').digest('hex').slice(0, 16)}`;
    const series = join(central, workspaceId, 'repo-health', repositoryId(repo), 'metrics-timeseries.csv');
    expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('honors URL-form GH_REPO overrides', () => {
    const workspace = join(root, 'gh-repo-url-workspace');
    const central = join(root, 'gh-repo-url-state');
    const repo = join(workspace, 'repo');
    const configDir = join(root, 'gh-repo-url-config');
    mkdirSync(repo, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-gh-repo-url' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/example/alpha.git']).status).toBe(0);
    const argsLog = join(root, 'gh-repo-url.log');
    const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_CONFIG_DIR: configDir,
        GH_REPO: 'https://github.com/example/beta',
        GH_HOST: '',
        GH_ARGS_LOG: argsLog,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const lines = readFileSync(argsLog, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.includes('--repo github.com/example/beta'))).toBe(true);
    const workspaceId = `ws-gh-repo-url-${createHash('sha256').update('ws-gh-repo-url').digest('hex').slice(0, 16)}`;
    const series = join(central, workspaceId, 'repo-health', idFromCanonical('github.com/example/beta'), 'metrics-timeseries.csv');
    expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('honors port-qualified GH_REPO selectors', () => {
    const workspace = join(root, 'gh-repo-port-workspace');
    const central = join(root, 'gh-repo-port-state');
    const repo = join(workspace, 'repo');
    const configDir = join(root, 'gh-repo-port-config');
    mkdirSync(repo, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-gh-repo-port' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/example/alpha.git']).status).toBe(0);
    const argsLog = join(root, 'gh-repo-port.log');
    const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_CONFIG_DIR: configDir,
        GH_REPO: 'ghe.example.com:8443/example/beta',
        GH_HOST: '',
        GH_ARGS_LOG: argsLog,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const lines = readFileSync(argsLog, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.includes('--repo ghe.example.com:8443/example/beta'))).toBe(true);
    const workspaceId = `ws-gh-repo-port-${createHash('sha256').update('ws-gh-repo-port').digest('hex').slice(0, 16)}`;
    const series = join(central, workspaceId, 'repo-health', idFromCanonical('ghe.example.com:8443/example/beta'), 'metrics-timeseries.csv');
    expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('falls back to native gh resolution when remotes fail repository parsing', () => {
    const workspace = join(root, 'parser-reject-workspace');
    const central = join(root, 'parser-reject-state');
    const configDir = join(root, 'parser-reject-config');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-parser-reject' }));
    const workspaceId = `ws-parser-reject-${createHash('sha256').update('ws-parser-reject').digest('hex').slice(0, 16)}`;
    const cases = [
      { name: 'invalid-host', remote: 'https://bad_host/example/alpha.git', host: 'bad_host' },
      { name: 'invalid-segment', remote: 'https://github.com/example/bad:name.git', host: '' },
      { name: 'malformed-url', remote: 'https://[invalid/example/alpha.git', host: '' },
      { name: 'extra-url-path', remote: 'https://github.com/example/too/many', host: '' },
      { name: 'malformed-scp', remote: 'git@github.com:example/%ZZ.git', host: '' },
    ];
    for (const entry of cases) {
      const repo = join(workspace, entry.name);
      mkdirSync(repo, { recursive: true });
      expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
      expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', entry.remote]).status).toBe(0);
      const argsLog = join(root, `parser-reject-${entry.name}.log`);
      const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...process.env,
          OMC_STATE_DIR: central,
          OMC_DISABLE_MULTIREPO: '',
          GH_CONFIG_DIR: configDir,
          GH_REPO: '',
          GH_HOST: entry.host,
          GH_ARGS_LOG: argsLog,
          PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
        },
      });
      expect(result.status, result.stderr).toBe(0);
      const lines = readFileSync(argsLog, 'utf8').trimEnd().split('\n');
      expect(lines).toHaveLength(3);
      expect(lines.every((line) => !line.includes('--repo'))).toBe(true);
      const series = join(central, workspaceId, 'repo-health', repositoryId(repo), 'metrics-timeseries.csv');
      expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    }
  });

  it('selects the last push URL when the fetch URL is local', () => {
    const workspace = join(root, 'push-url-workspace');
    const central = join(root, 'push-url-state');
    const configDir = join(root, 'push-url-config');
    const repo = join(workspace, 'repo');
    mkdirSync(repo, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-push-url' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', join(workspace, 'local-repo.git')]).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'set-url', '--push', 'origin', 'https://github.com/example/push-target.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'set-url', '--add', '--push', 'origin', 'https://github.com/example/push-final.git']).status).toBe(0);
    const argsLog = join(root, 'push-url.log');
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
    expect(lines.every((line) => line.includes('--repo github.com/example/push-final'))).toBe(true);
    const workspaceId = `ws-push-url-${createHash('sha256').update('ws-push-url').digest('hex').slice(0, 16)}`;
    const series = join(central, workspaceId, 'repo-health', idFromCanonical('github.com/example/push-final'), 'metrics-timeseries.csv');
    expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });
});
