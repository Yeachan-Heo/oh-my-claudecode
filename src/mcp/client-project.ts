/**
 * The directory one call of the memory group runs in (OMC_ONLY_TOOLS=memory). The call takes its directory at its start, and the whole
 * call runs inside it: withTrustedDirectory sets it for the readers of the trusted directory, and withWriteOrigin for the writes. The
 * working directory of the process is never changed, so two calls with two projects do not mix.
 *
 * The directory follows the memory directory rule without the roots step: OMC_MEMORY_PROJECT when it is set (a value that does not
 * resolve refuses the call), otherwise the directory the server started in. A directory in no project (the home directory, a filesystem
 * root, a folder outside git) is not refused here: the memory tools save to the library and say why.
 */
import { statSync } from 'node:fs';
import { resolveClientProject } from '../features/memory/projects.js';
import { withTrustedDirectory } from '../lib/trusted-directory.js';
import { withWriteOrigin } from '../lib/write-origin.js';

export type CallDirectory = { readonly ok: true; readonly directory: string } | { readonly ok: false; readonly reason: string };

/**
 * The directory of a call, settled once when the call starts. `startDirectory` is the directory the server started in; without
 * OMC_MEMORY_PROJECT it must still exist, or the call is refused with the reason.
 */
export function callDirectoryOf(env: Readonly<Record<string, string | undefined>>, startDirectory: string): CallDirectory {
  if (env.OMC_MEMORY_PROJECT === undefined) {
    if (isDirectory(startDirectory)) return { ok: true, directory: startDirectory };
    return { ok: false, reason: `the folder the server started in does not exist or cannot be read: ${startDirectory}. Restart the server.` };
  }
  const project = resolveClientProject(env, startDirectory);
  return project.ok ? { ok: true, directory: project.project.root } : { ok: false, reason: project.reason };
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Runs `run` with `directory` as the trusted directory and the write origin, for everything it starts, including after its awaits. */
export function inCallDirectory<T>(directory: string, run: () => T): T {
  return withTrustedDirectory(directory, () => withWriteOrigin(directory, run));
}
