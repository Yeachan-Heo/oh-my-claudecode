// Whether a real directory is too broad to be a project root or to search: the filesystem root, the home directory and each directory
// above the home directory. Shared by the pointer expansion (pointerCwdRoot in pre-tool-enforcer.mjs) and the root search guard
// (root-search.mjs), so both read the rule the same way.
import { parse, sep } from 'path';

// realPath: a real directory path. home: the real home directory, or null when it is unknown.
export function isBroadDirectory(realPath, home) {
  if (realPath === parse(realPath).root) return true;
  return typeof home === 'string' && (home === realPath || home.startsWith(realPath + sep));
}
