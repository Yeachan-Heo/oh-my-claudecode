/**
 * Matching of an `omc` CLI command line against a subcommand pattern. Shared by the hooks that let a subcommand through by its
 * text (pre-tool-enforcer.mjs) or that react to one after it ran (post-tool-verifier.mjs).
 */

// A bootstrap/exit bypass must apply to one indivisible command only. Reject shell
// chaining/expansion/redirection so a recognized token cannot smuggle other commands or
// file writes past the guard (e.g. `omc ultragoal checkpoint ... && npm test`, or
// `omc cancel > file`). See PR review on #3465.
export function isSingleShellCommand(command) {
  return typeof command === 'string'
    && command.trim().length > 0
    && !/[\n\r;&|`<>]|\$\(|<\(|>\(/.test(command);
}

const OMC_CLI_PREFIX_PATTERN = /^(?:(?:node|nodejs)\s+(?:"[^"\n]*[/\\]oh-my-claudecode\.js"|'[^'\n]*[/\\]oh-my-claudecode\.js'|[^\s;|&`]*[/\\]oh-my-claudecode\.js)|(?:omc|oh-my-claudecode|oh-my-claudecode\.js|gjc))\s+/;

export function matchesOmcCliSubcommand(command, subcommandPattern) {
  if (!isSingleShellCommand(command)) return false;
  const commandArgs = command.trim().replace(OMC_CLI_PREFIX_PATTERN, '');
  return commandArgs !== command.trim() && subcommandPattern.test(commandArgs);
}
