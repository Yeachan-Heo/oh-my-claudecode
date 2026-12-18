/**
 * Types for scripts/lib/codex-config-names.mjs.
 */

export const CODEX_MCP_SERVER_NAME_PATTERN: RegExp;

export function unescapeTomlString(value: string): string;

export function isValidTomlLiteralContent(content: string, allowNewlines?: boolean): boolean;

export function parseTomlQuotedString(value: string): string | undefined;

export function parseTomlKey(value: string): string | undefined;

export function parseTomlTableHeader(line: string): string[] | undefined;

export function scanCodexMcpServers(content: string): { names: Set<string>; skipped: string[] };

export function parseCodexMcpServerNames(content: string): Set<string>;
