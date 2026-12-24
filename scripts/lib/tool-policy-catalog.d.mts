/** Types of tool-policy-catalog.mjs (the TypeScript command and its test import it). */

/** One word of a Bash command. value is null when the tokenizer cannot decode the word. */
export interface BashWord {
  value: string | null;
  /** True when the word holds an expansion. */
  dynamic: boolean;
  /** The word as written, when the reader keeps it. */
  raw?: string;
  /** True when a substitution in the word runs a download. */
  subFetch: boolean;
}

/** An input redirection (< or <<<) with its word. */
export interface BashInput extends BashWord {
  op: string;
}

/** One simple command of a Bash text. */
export interface BashCommand {
  words: BashWord[];
  /** Values of the files of the output redirections. */
  targets: Array<string | null>;
  inputs: BashInput[];
  /** The text the command reads from its standard input, or null. */
  stdin: string | null;
}

/** The reading of a Bash text, as bashPipelines returns it. */
export interface BashReading {
  pipelines: BashCommand[][];
  /** True when the tokenizer cannot read the text. */
  unreadable: boolean;
}

/** The verdict of one catalog policy: allow, ask, deny or instruct, with the reason shown to the model. */
export interface CatalogDecision {
  decision: string;
  reason: string;
}

/** The call a catalog policy decides on. bash is null for a tool other than Bash. */
export interface CatalogCall {
  toolName: string;
  toolInput: Record<string, unknown>;
  cwd: string;
  params: Record<string, unknown>;
  bash: BashReading | null;
}

/** One catalog policy, as POLICIES lists it. */
export interface CatalogPolicyDefinition {
  name: string;
  category: string;
  description: string;
  events: string[];
  tools: string[];
  decide(call: CatalogCall): CatalogDecision;
}

/** The directories directly under the working directory that a recursive rm may remove by default. */
export const RM_EXEMPT: string[];

/** Every catalog policy, in the order the switch lists them. */
export const POLICIES: CatalogPolicyDefinition[];

/** The text a log row keeps: the argv or the path with the values of secrets replaced. */
export function maskArgv(text: string): string;

/** The pipelines of a Bash text: its own commands, those of its substitutions, and those of its bash -c texts. */
export function bashPipelines(text: string): BashReading;

/** The text a hit log keeps of a Bash call: the names of its commands, never their arguments. */
export function bashLogText(bash: BashReading, text: string): string;

/** The nearest ancestor of cwd that holds a .git entry, or cwd when there is none. The home directory is never a project root. */
export function projectRootOf(cwd: string, home?: string): string;
