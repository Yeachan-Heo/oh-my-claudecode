import type { CompressChainItem, RuleTest } from '../compress-rules.mjs';

export interface RtkRule {
  id: string;
  source: string;
  match: RegExp;
  chain: CompressChainItem[];
  tests: RuleTest[];
  savings: { command: string; file: string };
}

export function loadRtkRules(dir?: string): RtkRule[];
export declare const RTK_RULES: RtkRule[];
