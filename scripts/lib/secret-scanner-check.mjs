/**
 * Looks for a trace of a secret scanner in a repository: its pre-commit configuration, its hooks, or its
 * baseline file. The idea comes from kilocode's init-secret-check.md (MIT): after init, recommend a scanner when
 * the repository has none. Used by the secret-scan-hint command of scripts/omc-doctor.mjs.
 *
 * The hooks directory is the one git reports (git rev-parse --git-path hooks), so a core.hooksPath set in the
 * repository or globally is read where git would run the hooks.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Files of the repository (relative to its directory) that may hold a scanner.
const CONFIG_FILES = [
  '.pre-commit-config.yaml',
  '.pre-commit-config.yml',
  '.husky/pre-commit',
  'lefthook.yml',
  '.secrets.baseline',
  '.gitleaks.toml',
];
// Files whose presence alone is a trace: their name is the scanner's own configuration.
const TRACE_BY_NAME = new Set(['.secrets.baseline', '.gitleaks.toml']);
// Scanner names looked for in the text of a file (lower case).
const SCANNERS = ['detect-secrets', 'gitleaks', 'trufflehog', 'ggshield', 'git-secrets', 'secretlint'];

// The hooks directory git uses for the directory, or null when it is not in a git repository.
const gitHooksDir = (root) => {
  const result = spawnSync('git', ['-C', root, 'rev-parse', '--git-path', 'hooks'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (result.error || result.status !== 0) return null;
  return path.resolve(root, result.stdout.trim());
};

// The text of a regular file, or null when it cannot be read (missing, a directory, no permission).
const readText = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

// The name of a file as evidence: relative to the repository, or as given when it lies outside it.
const labelOf = (root, file) => {
  const relative = path.relative(root, file);
  const inside = relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  return inside ? relative.split(path.sep).join('/') : file;
};

// checkSecretScanner(dir) returns { repo, present, evidence }: repo says whether dir is in a git repository, present
// whether a trace of a scanner was found, and evidence lists each trace as "<file>" (a file named for a scanner)
// or "<file>:<scanner>" (a file whose text names one).
export function checkSecretScanner(dir) {
  const root = path.resolve(dir);
  const hooks = gitHooksDir(root);
  if (hooks === null) return { repo: false, present: false, evidence: [] };

  const candidates = [
    ...CONFIG_FILES.map((rel) => ({ file: path.join(root, rel), byName: TRACE_BY_NAME.has(rel) })),
    { file: path.join(hooks, 'pre-commit'), byName: false },
  ];
  const evidence = [];
  for (const { file, byName } of candidates) {
    const text = readText(file);
    if (text === null) continue;
    const label = labelOf(root, file);
    if (byName) evidence.push(label);
    const lower = text.toLowerCase();
    for (const scanner of SCANNERS) {
      if (lower.includes(scanner)) evidence.push(`${label}:${scanner}`);
    }
  }
  return { repo: true, present: evidence.length > 0, evidence };
}
