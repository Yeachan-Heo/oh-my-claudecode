// Error class of a failed tool call for the session trace (opt-in: OMC_TOOL_ERROR_TRACE=1).
//
// The idea (a small fixed set of error classes and a short masked excerpt per failure) follows claude-mem's
// docs/architecture/tool-error-qualification.md (Apache-2.0). The classes and patterns are written for OMC.
// For Bash and PowerShell, the error classes of shell-checks.mjs are a finer subclass: they come back as shell_class.
//
// Classes, checked in this order: interrupted (is_interrupt), user_rejected, permission_denied, timeout, not_found,
// invalid_input, exit_nonzero, mcp_error (tool name mcp__*, or an "MCP error" text), other.
//
// Nothing here throws on odd input: the caller is a hook, and the hook must keep working without the trace.

import { classifyToolErrors, maskSecrets } from './shell-checks.mjs';

export const TOOL_ERROR_EXCERPT_CHARS = 200;

const TEXT_RULES = [
  ['user_rejected', /\buser (?:rejected|declined|denied)\b|doesn't want to proceed|tool use was rejected/i],
  ['permission_denied', /permission denied|\bEACCES\b|\bEPERM\b|operation not permitted|requires approval/i],
  ['timeout', /\btimed? ?out\b|\bETIMEDOUT\b/i],
  ['not_found', /no such file|does not exist|\bENOENT\b|\bnot found\b/i],
  ['invalid_input', /InputValidationError|invalid (?:input|parameter|argument)|validation failed|missing required/i],
  ['exit_nonzero', /\bexit (?:code|status) \d+|\bexited with (?:code|status) \d+/i],
];

/**
 * Classify one failed tool call.
 * @param {string} toolName - tool_name of the hook input
 * @param {string} errorText - the error text of the hook input
 * @param {{ isInterrupt?: boolean }} [options] - is_interrupt of the hook input
 * @returns {{ error_class: string, shell_class?: string }}
 */
export function classifyToolError(toolName, errorText, { isInterrupt = false } = {}) {
  const name = typeof toolName === 'string' ? toolName : '';
  const text = typeof errorText === 'string' ? errorText : '';
  let errorClass;
  if (isInterrupt === true) {
    errorClass = 'interrupted';
  } else {
    const rule = TEXT_RULES.find(([, pattern]) => pattern.test(text));
    if (rule) errorClass = rule[0];
    else if (name.startsWith('mcp__') || /\bMCP error\b/i.test(text)) errorClass = 'mcp_error';
    else errorClass = 'other';
  }
  if (name === 'Bash' || name === 'PowerShell') {
    const shell = classifyToolErrors([text])[0];
    if (shell) return { error_class: errorClass, shell_class: shell.class };
  }
  return { error_class: errorClass };
}

/**
 * The error text as the trace keeps it: secrets masked, one line, at most 200 characters.
 * @param {string} errorText
 * @returns {string}
 */
export function toolErrorExcerpt(errorText) {
  const text = typeof errorText === 'string' ? errorText : '';
  return maskSecrets(text).replace(/\s+/g, ' ').trim().slice(0, TOOL_ERROR_EXCERPT_CHARS);
}
