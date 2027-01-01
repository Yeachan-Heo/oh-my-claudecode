import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type NativeProcessEnvironment = string[] | null | "unavailable";

export interface NativeContainedFs {
  openAt(directoryFd: number, name: string, flags: number, mode: number): number;
  mkdirAt(directoryFd: number, name: string, mode: number): void;
  statAt(directoryFd: number, name: string): {
    dev: number;
    ino: number;
    mode: number;
    nlink: number;
    size: number;
    mtimeMs: number;
  };
  renameAt(directoryFd: number, source: string, destination: string): void;
  unlinkAt(directoryFd: number, name: string): void;
  linkAt(directoryFd: number, source: string, destination: string): void;
  readDir(directoryFd: number): string[];
  /** For containment checks only. Never use this path for a mutation. */
  realpathFd(fd: number): string;
  /** Read the kernel process birth time; null means unavailable or not found. */
  processStartTime(pid: number): { seconds: number; microseconds: number } | null;
  /** The session of a process; null when it does not exist. */
  processSession(pid: number): number | null;
  /** The environment of a process; null when it does not exist, `unavailable` when the kernel hides it. */
  processEnvironment(pid: number): NativeProcessEnvironment;
  /** The working directory of a process; null when it does not exist. */
  processCwd(pid: number): string | null;
}

let loaded: NativeContainedFs | undefined;

/** The installed OMC package directory, found from this module's location (also through the bridge CJS build); null if absent. */
function findPackageDir(): string | null {
  let directory = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const manifest = join(directory, "package.json");
    if (existsSync(manifest)) {
      const metadata = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string };
      if (metadata.name === "oh-my-claude-sisyphus") return directory;
    }
    const parent = dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

/**
 * Repair command for a missing addon, with the package's absolute path so it runs from any directory.
 * `omc setup` runs the same script; a refused graph run prints this command.
 */
export function containedFsRepairCommand(): string {
  const packageDir = findPackageDir();
  const script = packageDir ? join(packageDir, "scripts", "postinstall-contained-fs.mjs") : join("scripts", "postinstall-contained-fs.mjs");
  return `node "${script}" --repair`;
}

/** Resolve from this installed module, including the bridge CJS import.meta polyfill. */
export function getNativeContainedFs(): NativeContainedFs {
  if (loaded) return loaded;
  const packageDir = findPackageDir();
  if (!packageDir) throw new Error("Cannot locate the OMC package for the contained filesystem backend");
  const binary = join(packageDir, "native", `contained-fs-${process.platform}-${process.arch}.node`);
  try {
    loaded = createRequire(import.meta.url)(binary) as NativeContainedFs;
    return loaded;
  } catch (cause) {
    throw new Error(`The contained filesystem backend is unavailable at ${binary}. Repair it with ${containedFsRepairCommand()} before running graph or team commands.`, { cause });
  }
}
