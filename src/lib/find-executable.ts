/**
 * Finds the executable a command name refers to. A name is looked up on a PATH; a path (absolute, or relative to a
 * working directory) is checked as it is. The debug adapters and the shared MCP server use it, and the shared server
 * passes the PATH its child will get, so the program it starts is the one the child would find.
 */
import { accessSync, constants, statSync } from 'fs';
import { delimiter, extname, isAbsolute, join, resolve } from 'path';

/**
 * The executable for `command`: an absolute or relative path (resolved against `cwd`), or a name looked up on
 * `pathValue`. Without `pathValue` the PATH of this process is searched. Returns null when it is not there.
 */
export function findExecutable(command: string, cwd: string, pathValue?: string): string | null {
  if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    return firstExecutable(executableNames(resolve(cwd, command)));
  }
  const path = pathValue ?? process.env.PATH ?? defaultExecutablePath();
  for (const dir of path.split(delimiter)) {
    // A relative PATH entry belongs to the adapter's cwd, not to the host process's working directory. On POSIX an
    // empty entry means the cwd too ('::/usr/bin'); on Windows an empty entry is not a search directory.
    const searchDir = dir === '' ? (process.platform === 'win32' ? null : resolve(cwd)) : isAbsolute(dir) ? dir : resolve(cwd, dir);
    if (!searchDir) continue;
    const found = firstExecutable(executableNames(join(searchDir, command)));
    if (found) return found;
  }
  return null;
}

/** What execvp searches when PATH is absent: glibc's _CS_PATH on Linux and macOS. */
function defaultExecutablePath(): string {
  return process.platform === 'win32' ? process.env.Path ?? '' : '/usr/local/bin:/usr/bin:/bin';
}

/** On Windows a command is a file with one of the PATHEXT extensions (gdb is gdb.exe). The PATHEXT launchers come
 * before the extensionless name: npm installs a POSIX shim beside the .cmd launcher, and the shim cannot start on Windows. */
function executableNames(path: string): string[] {
  if (process.platform !== 'win32') return [path];
  const extensions = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  if (extensions.includes(extname(path).toLowerCase())) return [path];
  return [...extensions.map((extension) => path + extension), path];
}

function firstExecutable(candidates: string[]): string | null {
  return candidates.find(isExecutableFile) ?? null;
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
