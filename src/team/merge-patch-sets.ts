// Patch ids of commit ranges, read through files because their output can be large.
import { execFileSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HEX_SHA } from './merge-git.js';


// Patch ids compare changes rather than commit ids, so a rebased or cherry-picked
// copy of an undone commit is recognised. Force the diff format with command-line
// options so the user's Git configuration cannot change which commits match.
const PATCH_LOG_OPTIONS = [
  '--no-merges',
  '--root',
  '-p',
  '--binary',
  '--full-index',
  '--no-renames',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--no-show-signature',
  '--no-decorate',
  '--no-notes',
  '--no-relative',
  '--diff-algorithm=myers',
  '--no-indent-heuristic',
  '--inter-hunk-context=0',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--format=commit %H',
];

export interface PatchSet {
  byCommit: Map<string, string>;
  ids: Set<string>;
  counts: Map<string, number>;
  commitCount: number;
}

/** Commits with this patch id, newest first. */
export function commitsWithPatch(patches: PatchSet, patchId: string): string[] {
  return Array.from(patches.byCommit).filter(([, id]) => id === patchId).map(([sha]) => sha);
}

// Context lines change when a rebase passes an edited neighbouring line. Context 0 keeps the id stable and is only
// used to find such copies. Context 3 decides everything that can release a worker.
export function computePatchSet(cwd: string, include: string, exclude: string, contextLines: 0 | 3): PatchSet {
  return readPatchSet(cwd, [`--unified=${contextLines}`, include, `^${exclude}`]);
}

/** Runs Git with its standard output written to `output`, and standard input read from `input` when given. */
function gitToFile(cwd: string, args: string[], output: string, input?: string): void {
  const out = openSync(output, 'w');
  const inFd = input === undefined ? undefined : openSync(input, 'r');
  try {
    execFileSync('git', args, { cwd, stdio: [inFd ?? 'ignore', out, 'pipe'], windowsHide: true });
  } finally {
    closeSync(out);
    if (inFd !== undefined) closeSync(inFd);
  }
}

/** The number of commits in the output of `git log -p`, read in parts because it can be larger than a string can be. */
function countPatchCommits(path: string): number {
  const file = openSync(path, 'r');
  try {
    const part = Buffer.alloc(1024 * 1024);
    let count = 0;
    let rest = '';
    for (;;) {
      const size = readSync(file, part, 0, part.length, null);
      const lines = (rest + part.toString('latin1', 0, size)).split('\n');
      if (size > 0) rest = lines.pop()!;
      count += lines.filter((line) => /^commit [0-9a-f]{40,64}$/.test(line)).length;
      if (size === 0) return count;
    }
  } finally {
    closeSync(file);
  }
}

function readPatchSet(cwd: string, args: string[]): PatchSet {
  const byCommit = new Map<string, string>();
  const ids = new Set<string>();
  const counts = new Map<string, number>();
  let commitCount = 0;
  // A diff can outgrow any fixed buffer, so Git writes it to a file that patch-id reads from disk.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-patch-')));
  try {
    const diffPath = join(dir, 'diff.patch');
    const idsPath = join(dir, 'patch-ids.txt');
    gitToFile(cwd, ['log', ...PATCH_LOG_OPTIONS, ...args], diffPath);
    if (statSync(diffPath).size === 0) return { byCommit, ids, counts, commitCount: 0 };
    commitCount = countPatchCommits(diffPath);
    gitToFile(cwd, ['patch-id', '--stable'], idsPath, diffPath);
    for (const line of readFileSync(idsPath, 'utf-8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length !== 2 || !HEX_SHA.test(parts[0]!) || !HEX_SHA.test(parts[1]!)) {
        throw new Error('patch_id_parse_failed');
      }
      byCommit.set(parts[1]!, parts[0]!);
      ids.add(parts[0]!);
      counts.set(parts[0]!, (counts.get(parts[0]!) ?? 0) + 1);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { byCommit, ids, counts, commitCount };
}
