import type { CompressRule, RuleSource } from './compress-rules-compile.mjs';

export { applyCompressRules, findCompressRule, METHODS, parseRulesText } from './compress-rules-compile.mjs';
export type { AppliedRule, CompressChainItem, CompressRule, RuleSource } from './compress-rules-compile.mjs';

export interface RuleFilePaths {
  user: string;
  project: string;
  trust: string;
}

export function readRulesFile(file: string, source: RuleSource): CompressRule[];
export function ruleFilePaths(options?: { projectDir?: string; home?: string }): RuleFilePaths;
export function trustRuleFile(projectFile: string, trustFile: string, now?: Date): { sha256: string; path: string };
export function loadCompressRules(paths: RuleFilePaths): { rules: CompressRule[]; notices: string[] };
export function claimCompressNotice(stateRoot: string, session: string): boolean;
