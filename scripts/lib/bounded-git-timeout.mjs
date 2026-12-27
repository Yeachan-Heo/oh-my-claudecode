import { execFileSync } from 'node:child_process';

// Budget-coherent PER-CALL ceiling for nested git calls in generic hooks.
// Git-bearing hooks declare 5s so Windows inner runtime (3500ms) covers
// supervisor startup (≤600ms) + 2000ms git + margin. Non-proportional
// by design (see #3493, #3920).
export const BOUNDED_GIT_TIMEOUT_MS = 2000;

// Lists the files git knows under `cwd` (tracked, or untracked and not ignored), relative to `cwd`.
// The caller passes the ceiling for this call; the call throws when git fails or runs past it.
export function listGitFiles(cwd, timeoutMs) {
  const output = execFileSync('git', ['-c', 'core.fsmonitor=false', 'ls-files', '--others', '--cached', '--exclude-standard', '-z'], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  return output.split('\0').filter(Boolean);
}
