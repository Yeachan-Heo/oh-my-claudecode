/**
 * A permission rule for every file under `dir`. Claude Code reads a leading `//` as an absolute path and matches Windows paths
 * in their POSIX form: a POSIX path already starts with `/`, while a drive path becomes `//c/...` (lowercase letter, no colon).
 */
export function absoluteDirRule(tool: string, dir: string): string {
  const slashed = dir
    .replace(/\\/g, '/')
    .replace(/^\/\/\?\/UNC\//i, '//')
    .replace(/^\/\/\?\//, '')
    .replace(/^([A-Za-z]):/, (_match, drive: string) => `/${drive.toLowerCase()}`);
  const rooted = slashed.startsWith('/') ? slashed : `/${slashed}`;
  return `${tool}(/${rooted.replace(/\/+$/, '')}/**)`;
}
