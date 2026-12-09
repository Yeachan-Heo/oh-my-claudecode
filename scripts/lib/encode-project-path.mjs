/**
 * Claude Code project-directory name encoding (hook-runtime mirror).
 *
 * Mirror of `src/utils/encode-project-path.ts` — keep the two in sync. The TS
 * helper is the source of truth; this `.mjs` copy exists because the hook
 * runtime loads raw scripts and cannot import the compiled `dist/` util.
 *
 * Claude Code stores a project's transcripts under
 * `~/.claude/projects/<encoded>`. This helper mirrors how Claude Code builds
 * that name. First, every character that is not
 * an ASCII letter or digit is replaced by `-` (path separators, dots, the
 * Windows drive colon, and also underscores, spaces, and non-ASCII characters).
 * For example:
 *
 *   POSIX:    /home/me/proj        -> -home-me-proj
 *   POSIX:    /home/me/my.proj     -> -home-me-my-proj
 *   POSIX:    /home/me/00_proj     -> -home-me-00-proj
 *   Windows:  C:\Users\me\proj     -> C--Users-me-proj
 *
 * Any character left unsanitized produces a name that never matches the real
 * directory, so any lookup keyed on the encoded name silently finds nothing.
 *
 * Long paths: when the sanitized name is longer than 200 characters, Claude
 * Code keeps the first 200 and appends `-<hash>`, where the hash is the
 * absolute value of a 32-bit Java-style string hash of the ORIGINAL path,
 * written in base 36. Checked against Claude Code 2.1.305.
 */
const MAX_ENCODED_LENGTH = 200;

/** Java-style 32-bit string hash over UTF-16 code units, as Claude Code uses. */
function stringHash(value) {
  let hash = 0;
  for (let i = 0; i < value.length; i++) {
    hash = ((hash << 5) - hash + value.charCodeAt(i)) | 0;
  }
  return hash;
}

export function encodeProjectPath(projectPath) {
  const sanitized = projectPath.replace(/[^a-zA-Z0-9]/g, '-');
  if (sanitized.length <= MAX_ENCODED_LENGTH) {
    return sanitized;
  }
  const suffix = Math.abs(stringHash(projectPath)).toString(36);
  return `${sanitized.slice(0, MAX_ENCODED_LENGTH)}-${suffix}`;
}
