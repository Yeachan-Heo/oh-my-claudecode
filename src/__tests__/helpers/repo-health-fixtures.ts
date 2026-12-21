import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { basename, delimiter, dirname, join } from 'path';
import { fileURLToPath } from 'url';

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const SKILLS_DIR = join(REPO_ROOT, 'skills');
export const COLLECTOR = join(SKILLS_DIR, 'repo-health', 'scripts', 'collect-metrics.mjs');
export const CSV_HEADER = 'date,open_issues,open_prs,prs_merged_7d,median_pr_merge_hours_7d,untriaged_issues';

export function rows(count: number, make: (number: number) => object): object[] {
  return Array.from({ length: count }, (_, index) => make(index + 1));
}

export const ISSUES = [
  { number: 1, labels: [] },
  { number: 2, labels: [] },
  { number: 3, labels: [{ name: 'bug' }] },
  { number: 4, labels: [{ name: 'enhancement' }] },
];

export const THREE_OPEN_PRS = [
  { number: 10, state: 'OPEN', createdAt: '2026-12-14T00:00:00Z', mergedAt: null },
  { number: 11, state: 'OPEN', createdAt: '2026-12-15T00:00:00Z', mergedAt: null },
  { number: 12, state: 'OPEN', createdAt: '2026-12-15T12:00:00Z', mergedAt: null },
];

export const MERGED_AND_OPEN_PRS = [
  // 10 h to merge, merged inside the 7 days ending on 2026-12-16
  { number: 20, state: 'MERGED', createdAt: '2026-12-10T00:00:00Z', mergedAt: '2026-12-10T10:00:00Z' },
  // 24 h to merge, merged inside the window
  { number: 21, state: 'MERGED', createdAt: '2026-12-12T00:00:00Z', mergedAt: '2026-12-13T00:00:00Z' },
  // merged before the window: not counted
  { number: 22, state: 'MERGED', createdAt: '2026-11-30T00:00:00Z', mergedAt: '2026-12-01T00:00:00Z' },
  { number: 23, state: 'OPEN', createdAt: '2026-12-15T00:00:00Z', mergedAt: null },
];

// Fake gh on PATH. The pull request list answers `--state merged` with `merged` and every other state with `open`.
// A null pull request list makes the fake exit 1, as gh does when it fails.
export function writeFakeGh(
  dir: string,
  pulls: { open: unknown[]; merged: unknown[] } | null,
  issues: unknown[] = ISSUES,
  delaySeconds = 0,
): void {
  mkdirSync(dir, { recursive: true });
  const pause = delaySeconds > 0 ? `sleep ${delaySeconds}\n    ` : '';
  const prBody = (rows: unknown[]) => `cat <<'EOF'\n${JSON.stringify(rows)}\nEOF`;
  const prOutput = pulls === null
    ? 'exit 1'
    : `case "$*" in
      *"--state merged"*)
        ${prBody(pulls.merged)}
        ;;
      *)
        ${prBody(pulls.open)}
        ;;
    esac`;
  const script = `#!/bin/sh
case "$1 $2" in
  "repo view") exit 1 ;;
esac
if [ -n "$GH_ARGS_LOG" ]; then printf '%s\\n' "$*" >> "$GH_ARGS_LOG"; fi
case "$1 $2" in
  "issue list")
    ${pause}cat <<'EOF'
${JSON.stringify(issues)}
EOF
    ;;
  "pr list")
    ${prOutput}
    ;;
  *) exit 1 ;;
esac
`;
  const path = join(dir, 'gh');
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}

export function runCollector(fakeDir: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [COLLECTOR, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${fakeDir}${delimiter}${process.env.PATH ?? ''}`, ...extraEnv },
  });
}

export function readRows(path: string): string[] {
  return readFileSync(path, 'utf8').trimEnd().split('\n');
}

export function normalizeGhHost(host: string): string {
  const trimmed = host.trim().toLowerCase();
  if (!trimmed) return '';
  let hostname = trimmed;
  let port = '';
  const portMatch = /^(.+?)(:\d+)$/.exec(trimmed);
  if (portMatch) {
    hostname = portMatch[1];
    port = portMatch[2];
  }
  if (hostname.endsWith('.github.com')) hostname = 'github.com';
  else if (hostname.endsWith('.github.localhost')) hostname = 'github.localhost';
  else if (hostname.endsWith('.ghe.com')) {
    const before = hostname.slice(0, -'.ghe.com'.length);
    const dot = before.lastIndexOf('.');
    hostname = `${dot >= 0 ? before.slice(dot + 1) : before}.ghe.com`;
  }
  return `${hostname}${port}`;
}

function canonicalFromParts(host: string, path: string): string {
  const normalizedHost = normalizeGhHost(host);
  if (!normalizedHost || !/^[a-z0-9.-]+(?::\d+)?$/.test(normalizedHost)) return '';
  const segments = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/');
  if (segments.length !== 2 || segments.some((segment) => !/^[a-z0-9._-]+$/i.test(segment) || segment === '.' || segment === '..')) return '';
  return `${normalizedHost}/${segments.join('/').toLowerCase()}`;
}

export function canonicalSelector(value: string, defaultHost = 'github.com'): string {
  const trimmed = value.trim();
  if (!trimmed || /^[./\\~]/.test(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) return '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return canonicalGitRemote(trimmed);
  const parts = trimmed.replace(/\/+$/g, '').split('/');
  if (parts.length === 2 && parts[0].includes(':')) return canonicalGitRemote(trimmed);
  if (parts.length < 2 || parts.length > 3) return '';
  const host = parts.length === 2 ? defaultHost : parts[0];
  return canonicalFromParts(host, parts.slice(-2).join('/'));
}

function hasUrlDotSegments(rawUrl: string): boolean {
  const afterScheme = rawUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
  const pathStart = afterScheme.search(/[/?#]/);
  if (pathStart < 0 || afterScheme[pathStart] !== '/') return false;
  const rawPath = afterScheme.slice(pathStart).replace(/[?#].*$/, '');
  return rawPath.split('/').some((segment) => {
    if (!segment) return false;
    try {
      const decoded = decodeURIComponent(segment);
      return decoded === '.' || decoded === '..';
    } catch {
      return true;
    }
  });
}

export function canonicalGitRemote(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || /^[./\\~]/.test(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) return '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    if (hasUrlDotSegments(trimmed)) return '';
    try {
      const url = new URL(trimmed);
      if (!['ssh:', 'git+ssh:', 'git:', 'http:', 'git+https:', 'https:'].includes(url.protocol)) return '';
      return canonicalFromParts(url.hostname, decodeURIComponent(url.pathname));
    } catch {
      return '';
    }
  }
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(trimmed);
  if (!scp) return '';
  try {
    return canonicalFromParts(scp[1], decodeURIComponent(scp[2]));
  } catch {
    return '';
  }
}

export function idFromCanonical(canonical: string): string {
  const name = canonical.split('/').pop()!.replace(/[^a-zA-Z0-9_-]/g, '_') || 'repo';
  return `${name}-${createHash('sha256').update(canonical).digest('hex').slice(0, 16)}`;
}

export function repositoryId(repo: string, ghRepo = '', ghHost = 'github.com'): string {
  const canonicalGh = canonicalSelector(ghRepo, ghHost);
  if (canonicalGh) return idFromCanonical(canonicalGh);
  const git = (args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  const top = git(['rev-parse', '--show-toplevel']).stdout.trim();
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir']).stdout.trim();
  const primary = basename(common) === '.git' && !common.includes('/.git/modules/') && dirname(common) !== top
    ? dirname(common)
    : top;
  const remote = git(['remote', 'get-url', 'origin']);
  const origin = remote.status === 0 ? remote.stdout.trim() : '';
  const canonicalOrigin = canonicalGitRemote(origin);
  if (canonicalOrigin) return idFromCanonical(canonicalOrigin);
  const source = origin || primary;
  const name = basename(primary).replace(/[^a-zA-Z0-9_-]/g, '_') || 'repo';
  return `${name}-${createHash('sha256').update(source).digest('hex').slice(0, 16)}`;
}
