/**
 * Lint of the text a model reads: tool and schema field descriptions, server instructions and hook texts.
 * The rules are this project's own; the idea of checking prompt text comes from context-mode (no text copied).
 */

/** Largest hook text in UTF-8 bytes. */
export const HOOK_TEXT_MAX_BYTES = 450;

export type PromptLintRule = 'caps' | 'doubt' | 'xml-directive' | 'length';

export interface PromptLintResult {
  rule: PromptLintRule;
  ok: boolean;
  /** What the rule matched or measured. Present only when ok is false. */
  detail?: string;
}

export interface PromptLintOptions {
  /** Hook texts also get the length rule. */
  hook?: boolean;
}

// Directive words are flagged only in capitals, so acronyms such as JSON, LSP or URL pass.
const CAPS = /\b(?:IMPORTANT|CRITICAL|MUST|NEVER|ALWAYS|REQUIRED)\b|\bDO NOT\b/g;
const DOUBT = /\b(?:maybe|might|perhaps|try to|if possible|if in doubt)\b/gi;
const XML_DIRECTIVE = /<\/?\s*(?:important|critical|system|instructions?|warning)\b[^>]*>/gi;

function matchRule(rule: PromptLintRule, pattern: RegExp, text: string): PromptLintResult {
  const found = text.match(pattern);
  if (!found) return { rule, ok: true };
  return { rule, ok: false, detail: [...new Set(found)].join(', ') };
}

/** Applies the lint rules to a text; the length rule only to hook texts. */
export function lintPromptText(text: string, options: PromptLintOptions = {}): PromptLintResult[] {
  const results: PromptLintResult[] = [
    matchRule('caps', CAPS, text),
    matchRule('doubt', DOUBT, text),
    matchRule('xml-directive', XML_DIRECTIVE, text),
  ];
  if (options.hook) {
    const bytes = Buffer.byteLength(text, 'utf8');
    results.push(
      bytes <= HOOK_TEXT_MAX_BYTES
        ? { rule: 'length', ok: true }
        : { rule: 'length', ok: false, detail: `${bytes} B, limit ${HOOK_TEXT_MAX_BYTES} B` },
    );
  }
  return results;
}
