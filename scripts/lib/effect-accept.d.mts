/** A rule of .omc/effect-accept.json: a tool call that performs a protected effect of one kind. */
export interface EffectRule {
  tool: string;
  match: string;
  effect_kind: string;
  require?: 'strict' | 'explicit_no_blind_retry';
  owner_authorization_ref?: string;
}

/** The rules file name, inside the .omc root. */
export const EFFECT_ACCEPT_RULES_FILE: string;

/** Lowercase letters, digits, `_` and `-`, at most 64 characters, starting with a letter. */
export const EFFECT_KIND_PATTERN: RegExp;

/** Parse the text of the rules file; any invalid rule makes the whole file invalid. */
export function parseEffectAcceptRules(text: string): { rules: EffectRule[]; error?: string };

/** Read the rules file; only an absent file (ENOENT) has no rules, an unreadable or invalid one has an `error`. */
export function loadEffectAcceptRules(filePath: string): { rules: EffectRule[]; error?: string };

/** The first rule of the tool whose match occurs in the call's string values; `*` covers every input. A Bash rule covers a Monitor call with a string `command`. */
export function findProtectedRule(rules: EffectRule[], toolName: string, toolInput: unknown): EffectRule | undefined;

/** Whether a call writes the rules file or moves/removes its `.omc` directory, compared without case. */
export function isEffectRulesWrite(toolName: string, toolInput: unknown): boolean;
export function removesPolicyDirectory(toolName: string, toolInput: unknown): boolean;

/** Shell commands and MCP calls, whose effects cannot be checked from the call itself. */
export function isGuardedToolName(toolName: string): boolean;
