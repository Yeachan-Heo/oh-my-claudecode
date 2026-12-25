export type RuleSource = 'user' | 'project';

export interface CompressChainItem {
  name: string;
  label: string;
  method: { name: string; takesArgument: boolean; run: (lines: string[], prepared: unknown) => string[] };
  prepared: unknown;
}

export interface RuleTest {
  name: string;
  input: string;
  expected: string;
}

export interface CompressRule {
  id: string;
  file: string;
  tool: string;
  command: RegExp | null;
  passthrough: boolean;
  chain: CompressChainItem[];
  tests: RuleTest[];
}

export interface AppliedRule {
  id: string;
  passthrough: boolean;
  text: string;
}

export declare const METHODS: ReadonlyArray<{ name: string; takesArgument: boolean }>;

/** Throws when the text of a regular expression has a quantified group that holds a quantifier. */
export function assertNoNestedQuantifier(source: string): void;
export function parseRulesText(text: string, source: { source: RuleSource; file: string }): CompressRule[];
export function findCompressRule(rules: CompressRule[], input: { tool: string; command: string | null }): CompressRule | null;
export function applyCompressRules(
  rules: CompressRule[],
  input: { tool: string; command: string | null; text: string },
): AppliedRule | null;
export function compileChain(chain: unknown[]): CompressChainItem[];
export function applyChain(chain: CompressChainItem[], text: string): string;
