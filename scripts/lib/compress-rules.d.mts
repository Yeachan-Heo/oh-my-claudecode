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

export interface RuleFilePaths {
  user: string;
  project: string | null;
  trust: string;
}

export interface AppliedRule {
  id: string;
  passthrough: boolean;
  text: string;
}

export declare const METHODS: ReadonlyArray<{ name: string; takesArgument: boolean }>;

export function parseRulesText(text: string, source: { source: RuleSource; file: string }): CompressRule[];
export function readRulesFile(file: string, source: RuleSource): CompressRule[];
export function hashText(text: string): string;
export function ruleFilePaths(options?: { stateRoot?: string | null; home?: string }): RuleFilePaths;
export function trustRuleFile(
  projectFile: string,
  trustFile: string,
  now?: Date,
  expectedSha256?: string | null,
): { sha256: string; path: string };
export function loadCompressRules(paths: RuleFilePaths): { rules: CompressRule[]; notices: string[]; failures: string[] };
export function findCompressRule(rules: CompressRule[], input: { tool: string; command: string | null }): CompressRule | null;
export function applyCompressRules(
  rules: CompressRule[],
  input: { tool: string; command: string | null; text: string },
): AppliedRule | null;
export function claimCompressNotice(stateRoot: string, session: string): boolean;
export function compileChain(chain: unknown[]): CompressChainItem[];
export function applyChain(chain: CompressChainItem[], text: string): string;
