import type { CompressRule, RuleSource } from './compress-rules-compile.mjs';

export { applyChain, applyCompressRules, compileChain, findCompressRule, METHODS, parseRulesText } from './compress-rules-compile.mjs';
export type { AppliedRule, CompressChainItem, CompressRule, RuleSource, RuleTest } from './compress-rules-compile.mjs';

export interface RuleFilePaths {
  user: string;
  project: string | null;
  trust: string;
}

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
export function claimCompressNotice(stateRoot: string, session: string): boolean;
