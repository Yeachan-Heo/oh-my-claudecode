'use strict';
/**
 * Claude Code project-directory name encoding (CommonJS mirror).
 *
 * Mirror of `src/utils/encode-project-path.ts` — keep the two in sync, like the
 * hook-runtime copy `scripts/lib/encode-project-path.mjs`. The TS helper is the
 * source of truth and documents the rule. This `.cjs` copy exists because CommonJS
 * scripts (`scripts/provider/*.cjs`) cannot `require()` the `.mjs` copy on every
 * supported Node version.
 *
 * Every character that is not an ASCII letter or digit becomes `-`. When the
 * result is longer than 200 characters, Claude Code keeps the first 200 and
 * appends `-<hash>`: the absolute value of a 32-bit Java-style string hash of
 * the ORIGINAL path, written in base 36. Checked against Claude Code 2.1.305.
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

function encodeProjectPath(projectPath) {
  const sanitized = projectPath.replace(/[^a-zA-Z0-9]/g, '-');
  if (sanitized.length <= MAX_ENCODED_LENGTH) {
    return sanitized;
  }
  const suffix = Math.abs(stringHash(projectPath)).toString(36);
  return `${sanitized.slice(0, MAX_ENCODED_LENGTH)}-${suffix}`;
}

module.exports = { encodeProjectPath };
