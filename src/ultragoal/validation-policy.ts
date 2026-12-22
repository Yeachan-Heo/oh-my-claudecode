import { execFileSync } from 'node:child_process';

// Risk-proportional validation: the level comes from the changed paths (and an optional declared risk that can
// only raise it). Comments are never read, because a path says nothing about them.

export type ValidationLevel = 'low' | 'medium' | 'high';
export type ValidationLane = 'unit' | 'types-lint' | 'qa' | 'code-review' | 'architect-review';

export interface ValidationPlan {
  base: string;
  level: ValidationLevel;
  lanes: ValidationLane[];
  paths: string[];
  /** Set when the default-branch base counts no commit (HEAD is at its merge-base), so only uncommitted paths are in `paths`. */
  note?: string;
}

/** Every validation lane, in the order the high level runs them. A finalize command names one of these in its `lane` field. */
export const VALIDATION_LANES: readonly ValidationLane[] = ['unit', 'types-lint', 'qa', 'code-review', 'architect-review'];

const LEVELS: readonly ValidationLevel[] = ['low', 'medium', 'high'];

const LANES_BY_LEVEL: Record<ValidationLevel, readonly ValidationLane[]> = {
  low: ['qa'],
  medium: ['unit', 'types-lint', 'qa', 'code-review'],
  high: VALIDATION_LANES,
};

// High-risk signals, as listed for the ralplan high-risk gate: auth and security, migrations, destructive changes,
// public API, and hook files.
const HIGH_RISK_PATH = /(^|\/)(auth|authn|authz|oauth|login|sso|migrations?|migrate|delete|destroy|purge|wipe|api|public-api|hooks)(\/|[-_.]|$)/i;
const HOOK_SCRIPT_PATH = /^scripts\/[^/]+\.(mjs|cjs|js)$/;
const PUBLIC_ENTRY_PATH = /^(src\/)?index\.(ts|js|mjs|cjs)$/;
// Documentation: docs/ and markdown files. The prompt files of this plugin (skills, agents, commands) are markdown too, but
// they are executable instructions, so they are not documentation.
const DOC_PATH = /^docs\/|\.md$/i;
const PROMPT_PATH = /^(skills|agents|commands)\//;

// The empty tree: the base of a branch with no default branch to compare with (every file of HEAD counts as changed).
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const DEFAULT_BRANCH_REFS = ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master'];

function isHighRiskPath(path: string): boolean {
  return HIGH_RISK_PATH.test(path) || HOOK_SCRIPT_PATH.test(path) || PUBLIC_ENTRY_PATH.test(path);
}

function isDocPath(path: string): boolean {
  return !PROMPT_PATH.test(path) && DOC_PATH.test(path);
}

/**
 * Chooses the validation level and the lanes that must run for a set of changed paths.
 * `declaredRisk` may raise the level from the paths; it never lowers it.
 */
export function selectValidationLanes(
  changedPaths: readonly string[],
  declaredRisk?: ValidationLevel,
): { level: ValidationLevel; lanes: ValidationLane[] } {
  if (declaredRisk !== undefined && !LEVELS.includes(declaredRisk)) {
    throw new Error(`Unknown declared risk "${String(declaredRisk)}"; use low, medium or high.`);
  }
  // Documentation is judged as documentation before the high-risk patterns: docs/HOOKS.md or docs/api/x.md stay low.
  const codePaths = [...new Set(changedPaths)].filter((path) => !isDocPath(path));
  let level: ValidationLevel = 'low';
  if (codePaths.some(isHighRiskPath)) level = 'high';
  else if (codePaths.length > 0) level = 'medium';
  if (declaredRisk !== undefined && LEVELS.indexOf(declaredRisk) > LEVELS.indexOf(level)) level = declaredRisk;
  return { level, lanes: [...LANES_BY_LEVEL[level]] };
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
}

function gitRefExists(cwd: string, ref: string): boolean {
  try {
    git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/** The base for the committed part of the change set: an explicit ref, else the merge-base with the default branch. */
export function resolveValidationBase(cwd: string, explicitBase?: string): string {
  if (explicitBase !== undefined) {
    if (!gitRefExists(cwd, explicitBase)) throw new Error(`Base "${explicitBase}" is not a commit.`);
    return git(cwd, ['rev-parse', '--verify', `${explicitBase}^{commit}`]).trim();
  }
  const defaultRef = DEFAULT_BRANCH_REFS.find((ref) => gitRefExists(cwd, ref));
  if (!defaultRef) return EMPTY_TREE;
  try {
    return git(cwd, ['merge-base', 'HEAD', defaultRef]).trim();
  } catch {
    return EMPTY_TREE;
  }
}

// -z keeps a non-ASCII path as it is: without it git quotes and escapes such a name, and the path rules would not match it.
function committedPaths(cwd: string, base: string): string[] {
  const range = base === EMPTY_TREE ? [EMPTY_TREE, 'HEAD'] : [`${base}...HEAD`];
  return git(cwd, ['diff', '--name-only', '-z', ...range]).split('\0').filter(Boolean);
}

// Staged, unstaged and untracked paths. With -z a rename carries its old path as a second entry, which is skipped.
function uncommittedPaths(cwd: string): string[] {
  const tokens = git(cwd, ['status', '--porcelain', '-z', '--untracked-files=all']).split('\0');
  const paths: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const entry = tokens[index];
    if (!entry) continue;
    paths.push(entry.slice(3));
    if (entry[0] === 'R' || entry[0] === 'C') index++;
  }
  return paths;
}

/** The validation plan of the working tree against a base (see resolveValidationBase). */
export function buildValidationPlan(cwd: string, options: { base?: string; risk?: ValidationLevel }): ValidationPlan {
  const base = resolveValidationBase(cwd, options.base);
  const committed = committedPaths(cwd, base);
  const paths = [...new Set([...committed, ...uncommittedPaths(cwd)])].sort();
  const { level, lanes } = selectValidationLanes(paths, options.risk);
  const countsNoCommit = options.base === undefined && base !== EMPTY_TREE && committed.length === 0;
  const note = countsNoCommit
    ? 'no commit is counted: HEAD is at the merge-base with the default branch; pass --base <ref> to count the commits of this story'
    : undefined;
  return { base, level, lanes, paths, ...(note ? { note } : {}) };
}
