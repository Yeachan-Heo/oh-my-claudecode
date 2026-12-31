// Types of lib/native-memory-dir.mjs for the TypeScript tests. Only the exports they use are declared.

type Env = Record<string, string | undefined>;

/** 'off' when Claude Code's auto memory is switched off, 'project-settings' when the project names its own directory, else null. */
export type NativeMemoryReason = 'off' | 'project-settings' | null;

export interface NativeMemoryLocation {
  /** The memory directory, also when it does not exist yet; null when the memory is off or named by the project. */
  dir: string | null;
  reason: NativeMemoryReason;
}

/** Where Claude Code keeps the auto memory of the project of `directory`, and why it is or is not used. */
export function locateNativeMemory(directory: string, env?: Env): NativeMemoryLocation;

/** The memory directory of `directory`, or null (see locateNativeMemory). */
export function nativeMemoryDir(directory: string, env?: Env): string | null;

/** The memory directory of `directory` when no setting chooses another one, also when the memory is off; it may not exist yet. */
export function defaultMemoryDir(directory: string, env?: Env): string;
