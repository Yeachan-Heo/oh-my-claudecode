/**
 * `.omc/policy.jsonc`: the reviewed posture a repository checks its Claude Code configuration against. The file is
 * written by hand and read with jsonc-parser. A file that does not parse, a key that is not defined, or a value of
 * the wrong type is one `policy/policy-jsonc-invalid` finding that names the key; the other sections are then not
 * applied. A section only checks what it names, so an absent section or key is no requirement.
 *
 * The section names of the policy file and the check ids follow the policy reference of openclaw (MIT licence,
 * docs/cli/policy/*.md): names and structure only, no text is copied.
 */

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { parse, printParseErrorCode, type ParseError } from 'jsonc-parser';
import { TIGHTENING_FLAGS } from '../lib/security-config.js';
import type { PolicyFinding } from './types.js';

export const POLICY_RELATIVE_PATH = join('.omc', 'policy.jsonc');
export const POLICY_INVALID_CHECK = 'policy/policy-jsonc-invalid';

// A type alias, not an interface: a document is read as a plain record of its sections.
export type PolicyDocument = {
  permissions?: { allowModes?: string[]; requireDeny?: string[]; denyAllow?: string[] };
  sandbox?: { requireEnabled?: boolean; requireStrictAllowlist?: boolean };
  mcp?: { servers?: { allow?: string[]; deny?: string[] }; denyRemote?: boolean };
  hooks?: { requireCommands?: string[]; denyCommands?: string[] };
  env?: { denyVars?: string[]; denyPlaintextSecrets?: boolean };
  plugins?: { allow?: string[]; deny?: string[] };
  omc?: { requireSecurity?: string[] };
};

type Spec =
  | { kind: 'boolean' }
  | { kind: 'strings' }
  | { kind: 'enumList'; values: readonly string[] }
  | { kind: 'object'; fields: Record<string, Spec> };

const BOOLEAN: Spec = { kind: 'boolean' };
const STRINGS: Spec = { kind: 'strings' };

const SPEC: Record<string, Spec> = {
  permissions: { kind: 'object', fields: { allowModes: STRINGS, requireDeny: STRINGS, denyAllow: STRINGS } },
  sandbox: { kind: 'object', fields: { requireEnabled: BOOLEAN, requireStrictAllowlist: BOOLEAN } },
  mcp: {
    kind: 'object',
    fields: {
      servers: { kind: 'object', fields: { allow: STRINGS, deny: STRINGS } },
      denyRemote: BOOLEAN,
    },
  },
  hooks: { kind: 'object', fields: { requireCommands: STRINGS, denyCommands: STRINGS } },
  env: { kind: 'object', fields: { denyVars: STRINGS, denyPlaintextSecrets: BOOLEAN } },
  plugins: { kind: 'object', fields: { allow: STRINGS, deny: STRINGS } },
  omc: { kind: 'object', fields: { requireSecurity: { kind: 'enumList', values: TIGHTENING_FLAGS } } },
};

const FIX_HINT = 'Fix or remove the key in .omc/policy.jsonc; no section of the policy is applied until the file is valid.';

function invalid(path: string, message: string): PolicyFinding {
  return {
    checkId: POLICY_INVALID_CHECK,
    message,
    ocPath: path === '' ? 'policy.jsonc' : `policy.jsonc:${path}`,
    fixHint: FIX_HINT,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkValue(value: unknown, spec: Spec, path: string, findings: PolicyFinding[]): void {
  if (spec.kind === 'boolean') {
    if (typeof value !== 'boolean') findings.push(invalid(path, `${path} must be true or false`));
    return;
  }
  if (spec.kind === 'strings' || spec.kind === 'enumList') {
    if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
      findings.push(invalid(path, `${path} must be a list of strings`));
      return;
    }
    if (spec.kind === 'enumList') {
      for (const item of value) {
        if (!spec.values.includes(item as string)) findings.push(invalid(path, `${path} has an unknown value "${item}"`));
      }
    }
    return;
  }
  if (!isObject(value)) {
    findings.push(invalid(path, `${path} must be an object`));
    return;
  }
  checkObject(value, spec.fields, path, findings);
}

function checkObject(value: Record<string, unknown>, fields: Record<string, Spec>, path: string, findings: PolicyFinding[]): void {
  for (const [key, entry] of Object.entries(value)) {
    const childPath = path === '' ? key : `${path}.${key}`;
    // Own keys only: an inherited name such as constructor is an unknown key, not a spec.
    const spec = Object.prototype.hasOwnProperty.call(fields, key) ? fields[key] : undefined;
    if (spec === undefined) {
      findings.push(invalid(childPath, `unknown key "${key}" in ${path === '' ? 'the policy' : path}`));
      continue;
    }
    checkValue(entry, spec, childPath, findings);
  }
}

/**
 * Parses the text of a policy file. A valid file gives the document and no findings; an invalid one gives no document
 * and one finding per problem. Comments and trailing commas are allowed (JSONC).
 */
export function parsePolicy(text: string): { policy: PolicyDocument | null; findings: PolicyFinding[] } {
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    // One finding per file: a parser usually reports the same break more than once.
    const first = errors[0];
    return {
      policy: null,
      findings: [invalid('', `the file is not valid JSONC: ${printParseErrorCode(first.error)} at offset ${first.offset}`)],
    };
  }
  if (!isObject(value)) {
    return { policy: null, findings: [invalid('', 'the policy must be a JSON object')] };
  }
  const findings: PolicyFinding[] = [];
  checkObject(value, SPEC, '', findings);
  if (findings.length > 0) return { policy: null, findings };
  return { policy: value as PolicyDocument, findings };
}

/** Reads and parses the policy file at `path`. `exists` is false when there is no file; a read error propagates. */
export function readPolicyFile(path: string): { exists: boolean; policy: PolicyDocument | null; findings: PolicyFinding[] } {
  if (!existsSync(path)) return { exists: false, policy: null, findings: [] };
  return { exists: true, ...parsePolicy(readFileSync(path, 'utf8')) };
}
