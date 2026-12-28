/**
 * The reason a Read deny or ask rule of the settings may cover the file, or null when none can. Fails closed: a rule set
 * that cannot be read is a reason too.
 */
export function readRuleRefusal(
  absolutePath: string,
  cwd: string,
  configDir: string,
  env?: NodeJS.ProcessEnv,
): string | null;
