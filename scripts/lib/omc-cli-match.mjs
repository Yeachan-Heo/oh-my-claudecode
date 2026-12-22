/**
 * Matching of an `omc` CLI command line against a subcommand pattern. Shared by the hooks that let a subcommand through by its
 * text (pre-tool-enforcer.mjs) or that react to one after it ran (post-tool-verifier.mjs).
 */

// A bootstrap/exit bypass must apply to one indivisible command only. Reject shell
// chaining/expansion so a recognized token cannot smuggle other commands past the guard
// (e.g. `omc ultragoal checkpoint ... && npm test`). See PR review on #3465.
// With OMC_CLI_REDIRECTION_GUARD=1 a `<` or `>` outside quotes is a redirection and is refused too
// (e.g. `omc cancel > file`); inside quotes it is argument text. A backslash escape outside quotes is kept as it
// is, and $'...' is matched the way bash reads it, so a quote that bash closes later cannot hide a redirection.
// Without the switch a redirection passes, as it did before the switch existed.
const QUOTED_OR_ESCAPED_PATTERN = /\\[\s\S]|\$'(?:\\[\s\S]|[^'\\])*'|'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g;

function hasUnquotedRedirection(command) {
  return /[<>]/.test(command.replace(QUOTED_OR_ESCAPED_PATTERN, (part) => (part.startsWith('\\') ? part : '')));
}

export function isSingleShellCommand(command) {
  return typeof command === 'string'
    && command.trim().length > 0
    && !/[\n\r;&|`]|\$\(|<\(|>\(/.test(command)
    && !(process.env.OMC_CLI_REDIRECTION_GUARD === '1' && hasUnquotedRedirection(command));
}

const OMC_CLI_PREFIX_PATTERN = /^(?:(?:node|nodejs)\s+(?:"[^"\n]*[/\\]oh-my-claudecode\.js"|'[^'\n]*[/\\]oh-my-claudecode\.js'|[^\s;|&`]*[/\\]oh-my-claudecode\.js)|(?:omc|oh-my-claudecode|oh-my-claudecode\.js|gjc))\s+/;

export function matchesOmcCliSubcommand(command, subcommandPattern) {
  if (!isSingleShellCommand(command)) return false;
  const commandArgs = command.trim().replace(OMC_CLI_PREFIX_PATTERN, '');
  return commandArgs !== command.trim() && subcommandPattern.test(commandArgs);
}
