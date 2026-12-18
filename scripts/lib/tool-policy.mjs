// Tool policy: the switch files that enable the catalog policies (tool-policy-catalog.mjs), the decision a policy hit gets, and the
// hit log. The hook (pre-tool-enforcer.mjs) and the omc tool-policy command both read this module.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { POLICIES } from './tool-policy-catalog.mjs';

export const CONFIRM_HINT = 'Run it yourself after confirming, or disable the policy.';

// The switch files in precedence order: the project file, the local file (meant for git ignore), the user file.
export const SCOPES = ['project', 'local', 'user'];

const BYPASS_MODES = new Set(['bypassPermissions', 'dontAsk']);

// The decision of a policy hit. A destructive policy's deny becomes ask where a prompt can answer it: in the auto mode, and in the
// default mode while the session is careful. Under bypassPermissions and dontAsk no prompt shows, so the deny stays.
export function decisionFor(policy, decision, { permissionMode = '', careful = false } = {}) {
  if (decision !== 'deny' || policy.category !== 'destructive') return decision;
  if (BYPASS_MODES.has(permissionMode)) return 'deny';
  if (permissionMode === 'auto' || careful) return 'ask';
  return 'deny';
}

export function scopePath(scope, cwd, home = homedir()) {
  if (scope === 'project') return join(cwd, '.omc', 'tool-policies.json');
  if (scope === 'local') return join(cwd, '.omc', 'tool-policies.local.json');
  return join(home, '.omc', 'tool-policies.json');
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// The contents of a switch file, or null when it is missing or does not read as a JSON object.
function readScope(path) {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    return isObject(data) ? data : null;
  } catch {
    return null;
  }
}

// The switch: the policies that the scope files enable (the sum over the files), the parameters of each policy from the first file
// that defines it, and the mode and hint from the first file that sets them. Names that are not in the catalog are ignored.
export function loadToolPolicyConfig(cwd, home = homedir()) {
  const scopes = SCOPES.map((scope) => readScope(scopePath(scope, cwd, home))).filter((data) => data !== null);
  const enabled = new Set();
  for (const data of scopes) {
    if (!Array.isArray(data.enabledPolicies)) continue;
    for (const name of data.enabledPolicies) {
      if (typeof name === 'string' && POLICIES.some((policy) => policy.name === name)) enabled.add(name);
    }
  }
  const first = (key, valid) => scopes.map((data) => data[key]).find(valid);
  return {
    enabled,
    paramsOf(name) {
      const params = scopes.map((data) => data.policyParams).find((value) => isObject(value) && isObject(value[name]));
      return params ? params[name] : {};
    },
    mode: first('mode', (value) => value === 'observe' || value === 'enforce') ?? 'enforce',
    hint: first('hint', (value) => typeof value === 'string' && value !== '') ?? '',
  };
}

// Adds a policy to the enabled list of one switch file, or removes it from the list. The file is created when it is missing. A file
// that exists but does not read as a JSON object is refused, so no other setting is overwritten.
export function setPolicyEnabled({ cwd, home = homedir(), scope, name, enabled }) {
  if (!POLICIES.some((policy) => policy.name === name)) throw new Error(`unknown policy: ${name}`);
  if (!SCOPES.includes(scope)) throw new Error(`unknown scope: ${scope}`);
  const path = scopePath(scope, cwd, home);
  let data = {};
  if (existsSync(path)) {
    data = readScope(path);
    if (data === null) throw new Error(`${path} does not read as a JSON object`);
  }
  const current = Array.isArray(data.enabledPolicies) ? data.enabledPolicies.filter((value) => typeof value === 'string') : [];
  data.enabledPolicies = enabled ? [...new Set([...current, name])] : current.filter((value) => value !== name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
  return path;
}
