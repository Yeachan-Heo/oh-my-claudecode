/**
 * Claude Code project-directory name encoding.
 *
 * Claude Code stores a project's transcripts under
 * `~/.claude/projects/<encoded>`. This helper mirrors how Claude Code builds
 * that name. First, every character that is not
 * an ASCII letter or digit is replaced by `-`. That covers path separators,
 * dots, and the Windows drive colon, but also — importantly — underscores,
 * spaces, and non-ASCII characters. For
 * example:
 *
 *   POSIX:    /home/me/proj        -> -home-me-proj
 *   POSIX:    /home/me/my.proj     -> -home-me-my-proj
 *   POSIX:    /home/me/00_proj     -> -home-me-00-proj
 *   Windows:  C:\Users\me\proj     -> C--Users-me-proj
 *
 * Any character left unsanitized produces a name that never matches the real
 * directory, so any lookup keyed on the encoded name finds zero transcripts.
 * Replacing only `/ \ . :` left underscores intact, which broke `session_search`
 * in `current` scope for every project whose path contained `_` (see #3329); the
 * earlier drive-colon-only fix had the same shape on Windows.
 *
 * Long paths: when the sanitized name is longer than 200 characters, Claude
 * Code keeps the first 200 and appends `-<hash>`, where the hash is the
 * absolute value of a 32-bit Java-style string hash of the ORIGINAL path,
 * written in base 36. Without this step every lookup for a path over 200
 * characters (deep checkouts, `.claude/worktrees/agent-*` worktrees) finds
 * zero transcripts. Checked against Claude Code 2.1.305.
 *
 * This helper is the single source of truth for the encoding: both the session
 * history search (`features/session-history-search`) and the worktree
 * transcript resolver (`lib/worktree-paths`) must encode identically — keeping
 * the rule in one place prevents the two from drifting apart (the drive-colon
 * fix originally landed only in session-history-search; see PR #3274).
 */
const MAX_ENCODED_LENGTH = 200;

/** Longer directory names include a hash in place of the original path tail. */
export function isTruncatedProjectDirectory(directory: string): boolean {
  return directory.length > MAX_ENCODED_LENGTH;
}

/** Java-style 32-bit string hash over UTF-16 code units, as Claude Code uses. */
function stringHash(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i++) {
    hash = ((hash << 5) - hash + value.charCodeAt(i)) | 0;
  }
  return hash;
}

function sanitize(projectPath: string): string {
  return projectPath.replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * The start of the directory name that a path and every path below it share, before any truncation: a directory below a
 * project starts with the encoded project name followed by `-`. The directory name of a sibling project can start the same way.
 */
export function projectDirectoryPrefix(projectPath: string): string {
  return sanitize(projectPath).slice(0, MAX_ENCODED_LENGTH);
}

export function encodeProjectPath(projectPath: string): string {
  const sanitized = sanitize(projectPath);
  if (sanitized.length <= MAX_ENCODED_LENGTH) {
    return sanitized;
  }
  const suffix = Math.abs(stringHash(projectPath)).toString(36);
  return `${sanitized.slice(0, MAX_ENCODED_LENGTH)}-${suffix}`;
}
