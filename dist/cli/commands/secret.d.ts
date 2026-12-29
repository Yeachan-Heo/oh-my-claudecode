import { Command } from 'commander';
/** The secrets commands run only while the secrets group is enabled: OMC_ENABLE_TOOLS names it and OMC_DISABLE_TOOLS does not. */
export declare function assertSecretsEnabled(env?: NodeJS.ProcessEnv): void;
/**
 * The value of a file, without the one line end that an editor adds and without the UTF-8 byte order mark that PowerShell writes.
 * UTF-16 text and any file with a NUL byte are refused: they are not the value the file holds once read as UTF-8.
 */
export declare function valueFromFile(file: string): string;
/** What `omc secret proxy` starts: the program and its arguments, or for a Windows shim the cmd.exe line that runs it. */
export interface CommandLaunch {
    command: string;
    args: string[];
    windowsVerbatimArguments?: boolean;
}
/** The names that a Windows PATH lookup takes: letters, digits, and . _ + - (g++ is one). */
export declare const WINDOWS_COMMAND_NAME: RegExp;
/**
 * The launch of `omc secret proxy -- <command>`. A name with a path separator or a drive letter runs as given; a bare name is looked up
 * on PATH by `resolve`. On Windows npm installs commands such as npm, npx and wrangler as .cmd shims, which CreateProcess cannot start:
 * a .cmd or .bat runs through cmd.exe (from ComSpec, else SystemRoot) with every argument quoted for cmd. Elsewhere the command runs as given.
 */
export declare function commandLaunch(argv: string[], platform: NodeJS.Platform, resolve: (name: string) => string, env?: NodeJS.ProcessEnv): CommandLaunch;
/**
 * Runs the launch with the given environment and resolves with its exit code. A SIGTERM or SIGHUP to omc goes to the command too,
 * so stopping omc stops the command; the listeners are removed once the command has exited.
 */
export declare function runCommand(launch: CommandLaunch, env: NodeJS.ProcessEnv): Promise<number>;
/**
 * `omc secret`: store, list and delete secrets kept outside the conversation. A value is typed on a terminal without echo, or
 * read from --value-file; no command prints a value.
 */
export declare function secretCommand(): Command;
