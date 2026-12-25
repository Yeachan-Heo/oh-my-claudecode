export interface CommandInvocation {
  file: string;
  args: string[];
  windowsVerbatimArguments: boolean;
}

export interface CommandInvocationOptions {
  platform?: NodeJS.Platform;
  comspec?: string;
}

/** The package bin script a .cmd or .bat shim starts, or null. A shim can name other files (node.exe), so every target is tried. */
export function binScriptOf(shim: string): string | null;

/**
 * How spawn starts a program with its arguments on this platform. Throws, before anything starts, when a .cmd or .bat path or
 * argument holds a character cmd.exe would read.
 */
export function commandInvocation(program: string, args: string[], options?: CommandInvocationOptions): CommandInvocation;

/** The absolute file a bare command name starts on Windows, or null when no PATH entry holds name.exe or name.cmd. */
export function findWindowsCommand(name: string, pathValue?: string): string | null;
