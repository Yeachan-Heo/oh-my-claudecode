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
import { REPLY_PLATFORMS, TEAM_PROVIDERS, WORKER_PERMISSION_PROFILES } from './vocabulary.js';
import type { PolicyFinding } from './types.js';

export const POLICY_RELATIVE_PATH = join('.omc', 'policy.jsonc');
export const POLICY_INVALID_CHECK = 'policy/policy-jsonc-invalid';

// Type aliases, not interfaces: a document is read as a plain record of its sections.
export type PolicySections = {
  permissions?: { allowModes?: string[]; requireDeny?: string[]; denyAllow?: string[] };
  sandbox?: { requireEnabled?: boolean; requireStrictAllowlist?: boolean };
  mcp?: { servers?: { allow?: string[]; deny?: string[] }; denyRemote?: boolean };
  hooks?: { requireCommands?: string[]; denyCommands?: string[] };
  env?: { denyVars?: string[]; denyPlaintextSecrets?: boolean };
  plugins?: { allow?: string[]; deny?: string[] };
  omc?: { requireSecurity?: string[] };
  team?: {
    roleRouting?: { allowProviders?: string[]; denyProviders?: string[] };
    workers?: { allowPermissionProfiles?: string[] };
  };
  ingress?: { reply?: { requireAuthorizedUsers?: boolean; allowPlatforms?: string[] } };
};

/** A scope names team roles (its permissions, sandbox and team sections apply to them) or reply channels (its ingress applies). */
export type PolicyScope = Pick<PolicySections, 'permissions' | 'sandbox' | 'team' | 'ingress'> & {
  roles?: string[];
  channels?: string[];
};

export type PolicyDocument = PolicySections & { scopes?: Record<string, PolicyScope> };

type Spec =
  | { kind: 'boolean' }
  | { kind: 'strings' }
  | { kind: 'enumList'; values: readonly string[] }
  | { kind: 'object'; fields: Record<string, Spec> }
  | { kind: 'map'; value: Spec };

const BOOLEAN: Spec = { kind: 'boolean' };
const STRINGS: Spec = { kind: 'strings' };

const PERMISSIONS: Spec = { kind: 'object', fields: { allowModes: STRINGS, requireDeny: STRINGS, denyAllow: STRINGS } };
const SANDBOX: Spec = { kind: 'object', fields: { requireEnabled: BOOLEAN, requireStrictAllowlist: BOOLEAN } };
const MCP: Spec = {
  kind: 'object',
  fields: {
    servers: { kind: 'object', fields: { allow: STRINGS, deny: STRINGS } },
    denyRemote: BOOLEAN,
  },
};
const HOOKS: Spec = { kind: 'object', fields: { requireCommands: STRINGS, denyCommands: STRINGS } };
const ENV: Spec = { kind: 'object', fields: { denyVars: STRINGS, denyPlaintextSecrets: BOOLEAN } };
const PLUGINS: Spec = { kind: 'object', fields: { allow: STRINGS, deny: STRINGS } };
const OMC: Spec = { kind: 'object', fields: { requireSecurity: { kind: 'enumList', values: TIGHTENING_FLAGS } } };
const TEAM: Spec = {
  kind: 'object',
  fields: {
    roleRouting: {
      kind: 'object',
      fields: {
        allowProviders: { kind: 'enumList', values: TEAM_PROVIDERS },
        denyProviders: { kind: 'enumList', values: TEAM_PROVIDERS },
      },
    },
    workers: {
      kind: 'object',
      fields: { allowPermissionProfiles: { kind: 'enumList', values: WORKER_PERMISSION_PROFILES } },
    },
  },
};
const INGRESS: Spec = {
  kind: 'object',
  fields: {
    reply: {
      kind: 'object',
      fields: {
        requireAuthorizedUsers: BOOLEAN,
        allowPlatforms: { kind: 'enumList', values: REPLY_PLATFORMS },
      },
    },
  },
};

const SPEC: Record<string, Spec> = {
  permissions: PERMISSIONS,
  sandbox: SANDBOX,
  mcp: MCP,
  hooks: HOOKS,
  env: ENV,
  plugins: PLUGINS,
  omc: OMC,
  team: TEAM,
  ingress: INGRESS,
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
  if (spec.kind === 'map') {
    if (!isObject(value)) {
      findings.push(invalid(path, `${path} must be an object`));
      return;
    }
    for (const [name, entry] of Object.entries(value)) checkValue(entry, spec.value, `${path}.${name}`, findings);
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
    const spec = fields[key];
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
