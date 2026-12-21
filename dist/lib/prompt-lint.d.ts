/**
 * Lint of the text a model reads: tool and schema field descriptions, server instructions and hook texts.
 * The rules are this project's own; the idea of checking prompt text comes from context-mode (no text copied).
 */
/** Largest hook text in UTF-8 bytes. */
export declare const HOOK_TEXT_MAX_BYTES = 450;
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
/** Applies the lint rules to a text; the length rule only to hook texts. */
export declare function lintPromptText(text: string, options?: PromptLintOptions): PromptLintResult[];
