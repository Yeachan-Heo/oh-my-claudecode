// Protected paths of the pull request precheck (scripts/lib/pr-safety-precheck.mjs): the OMC authority surface. A change to one of them
// needs a maintainer before the review, because it decides what the build runs or what the review agent reads as instructions.
// Matching is case-insensitive, as macOS and Windows file systems are.

// Directory names that are protected wherever they stand, so a nested copy in a monorepo (pkg/.github/workflows/ci.yml) counts too.
// The last segment of a path is a file name and is not compared here.
const PROTECTED_DIR_SEGMENTS = new Set(['.claude', '.github', '.claude-plugin', '.husky', '.omc']);
// Top-level directories the build or the install runs.
const PROTECTED_DIR_PREFIXES = ['hooks/', 'scripts/', 'skills/', 'agents/', 'commands/', 'templates/', 'bridge/', 'bin/'];
// Context, manifest and settings files load from any depth, so a nested copy steers the agent or the install too.
// Compared lowercase: macOS and Windows file systems open `claude.md` as CLAUDE.md, and the agent loads CLAUDE.local.md as instructions too.
const PROTECTED_FILE_NAMES = new Set([
  'claude.md',
  'claude.local.md',
  'agents.md',
  'package.json',
  'package-lock.json',
  '.mcp.json',
  '.npmrc',
  'settings.json',
  'settings.local.json',
]);

export function isProtectedPath(path) {
  const lower = path.toLowerCase();
  const segments = lower.split('/');
  return (
    PROTECTED_DIR_PREFIXES.some((prefix) => lower.startsWith(prefix)) ||
    segments.slice(0, -1).some((segment) => PROTECTED_DIR_SEGMENTS.has(segment)) ||
    PROTECTED_FILE_NAMES.has(segments[segments.length - 1])
  );
}
