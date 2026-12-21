// Tool policy: the switch files that enable the catalog policies (tool-policy-catalog.mjs), the decision a policy hit gets, and the
// hit log. The hook (pre-tool-enforcer.mjs) and the omc tool-policy command both read this module.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { POLICIES, bashLogText, bashPipelines, maskArgv } from './tool-policy-catalog.mjs';
import { evaluateCustomPolicies, evaluatePackPolicies, policyTimeoutMs } from './tool-policy-custom.mjs';

export const CONFIRM_HINT = 'Run it yourself after confirming, or disable the policy.';
export const LOG_FILE = 'tool-policy-log.jsonl';

// The switch files in precedence order: the project file, the local file (meant for git ignore), the user file.
export const SCOPES = ['project', 'local', 'user'];

// A policy of an installed pack is named pack/policy in the switch files.
export const isPackPolicyName = (name) => /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/.test(name);
const isKnownName = (name) => POLICIES.some((policy) => policy.name === name) || isPackPolicyName(name);

const BYPASS_MODES = new Set(['bypassPermissions', 'dontAsk']);

// The strength of a decision: when several policies hit, the strongest one is enforced.
const STRENGTH = { instruct: 0, ask: 1, deny: 2 };

// A Bash text the tokenizer cannot read: every enabled Bash policy except the advice one refuses it, since none can check it.
const UNREADABLE = { decision: 'deny', reason: 'the command cannot be read, so the policy cannot check it' };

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

// The verdict of one catalog policy for one call, before decisionFor. The hook and omc tool-policy backtest both use it.
export function decideCatalogPolicy(policy, call) {
  return call.bash?.unreadable === true && policy.category !== 'advice' ? UNREADABLE : policy.decide(call);
}

// The switch: the policies that the scope files enable (the sum over the files, so a repository can add policies). The parameters,
// the mode and the hint come from the user and local files only: a cloned repository's project file cannot switch enforcement
// off, change a policy's allow list or put text into the denial. Names that are not in the catalog are ignored.
export function loadToolPolicyConfig(cwd, home = homedir()) {
  const files = SCOPES.map((scope) => ({ scope, data: readScope(scopePath(scope, cwd, home)) })).filter(({ data }) => data !== null);
  const enabled = new Set();
  for (const { data } of files) {
    if (!Array.isArray(data.enabledPolicies)) continue;
    for (const name of data.enabledPolicies) {
      if (typeof name === 'string' && isKnownName(name)) enabled.add(name);
    }
  }
  const owned = files.filter(({ scope }) => scope !== 'project').map(({ data }) => data);
  const first = (key, valid) => owned.map((data) => data[key]).find(valid);
  return {
    enabled,
    paramsOf(name) {
      const params = owned.map((data) => data.policyParams).find((value) => isObject(value) && isObject(value[name]));
      return params ? params[name] : {};
    },
    mode: first('mode', (value) => value === 'observe' || value === 'enforce') ?? 'enforce',
    hint: first('hint', (value) => typeof value === 'string' && value !== '') ?? '',
  };
}

// Adds a policy to the enabled list of one switch file, or removes it from the list. The file is created when it is missing. A file
// that exists but does not read as a JSON object is refused, so no other setting is overwritten.
export function setPolicyEnabled({ cwd, home = homedir(), scope, name, enabled }) {
  if (!isKnownName(name)) throw new Error(`unknown policy: ${name}`);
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

// The argv of a Bash call, or the path of a write call, for the log.
const describeCall = (input) => [input.command, input.file_path, input.path].find((value) => typeof value === 'string') ?? '';

// The log is advisory: a row that cannot be written does not change the decision.
function appendLog(stateDir, rows) {
  if (!stateDir || rows.length === 0) return;
  try {
    mkdirSync(stateDir, { recursive: true });
    appendFileSync(join(stateDir, LOG_FILE), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
  } catch {
    // Dropped: the decision is the same without the row.
  }
}

// The decision for one tool call under the switch: null when nothing hits or the switch is off, otherwise { decision, policy, reason }
// with decision deny, ask or instruct. The hits are the enabled catalog policies, then the custom policy files and their outcomes;
// the strongest hit is the one enforced (deny over ask over instruct), a tie goes to the earlier hit, and the reason names the
// other hits too. Observe mode logs each hit as would-<decision> and lets the call through. Every hit, and every untrusted, failed
// or timed-out custom policy, adds a row to the log. dryRun (omc tool-policy test) enforces in every mode and logs nothing.
export async function evaluateToolPolicies({
  toolName,
  toolInput,
  payload = {},
  sessionId = '',
  cwd,
  home = homedir(),
  permissionMode = '',
  careful = false,
  stateDir,
  env = process.env,
  dryRun = false,
}) {
  if (env.OMC_TOOL_POLICIES === '0') return null;
  const config = loadToolPolicyConfig(cwd, home);
  const input = isObject(toolInput) ? toolInput : {};
  const hits = [];
  const bash = toolName === 'Bash' && typeof input.command === 'string' ? bashPipelines(input.command) : null;
  for (const policy of POLICIES) {
    if (!config.enabled.has(policy.name) || !policy.tools.includes(toolName)) continue;
    const result = decideCatalogPolicy(policy, { toolName, toolInput: input, cwd, params: config.paramsOf(policy.name), bash });
    if (result.decision === 'allow') continue;
    const decision = decisionFor(policy, result.decision, { permissionMode, careful });
    hits.push({ policy: policy.name, category: policy.category, decision, reason: result.reason });
  }
  const call = { eventType: 'PreToolUse', toolName, toolInput: input, payload, sessionId };
  const timeoutMs = policyTimeoutMs(env);
  const packNames = [...config.enabled].filter(isPackPolicyName);
  const outcomes = [
    ...(await evaluateCustomPolicies({ call, cwd, home, timeoutMs })),
    ...(await evaluatePackPolicies({ names: packNames, call, home, timeoutMs })),
  ];
  for (const outcome of outcomes) {
    if (outcome.status === 'ok' && outcome.decision !== 'allow') {
      hits.push({ policy: outcome.policy, category: undefined, decision: outcome.decision, reason: outcome.reason });
    } else if (outcome.status === 'unavailable') {
      hits.push({ policy: outcome.policy, category: undefined, decision: outcome.decision, reason: outcome.reason });
    }
  }
  const observe = config.mode === 'observe' && !dryRun;
  const at = new Date().toISOString();
  const argv = bash ? bashLogText(bash, input.command) : maskArgv(describeCall(input)).slice(0, 300);
  const rows = [
    ...hits.map((hit) => ({ policy: hit.policy, decision: observe ? `would-${hit.decision}` : hit.decision })),
    ...outcomes
      .filter((outcome) => outcome.status !== 'ok' && outcome.status !== 'unavailable')
      .map((outcome) => ({ policy: outcome.policy, decision: outcome.status })),
  ];
  if (!dryRun) appendLog(stateDir, rows.map((row) => ({ at, ...row, tool: toolName, argv })));
  if (observe || hits.length === 0) return null;
  const strongest = hits.reduce((best, hit) => (STRENGTH[hit.decision] > STRENGTH[best.decision] ? hit : best));
  let text = `[tool-policy ${strongest.policy}] ${strongest.reason}.`;
  const others = hits.filter((hit) => hit !== strongest).map((hit) => hit.policy);
  if (others.length > 0) text += ` Also matched: ${others.join(', ')}.`;
  if (strongest.decision === 'deny' && strongest.category === 'destructive') text += ` ${CONFIRM_HINT}`;
  if (config.hint) text += ` ${config.hint}`;
  return { decision: strongest.decision, policy: strongest.policy, reason: text };
}

// The hit log summarised: the rows, and the count of each decision per policy (what `omc tool-policy review` prints).
export function summarizeToolPolicyLog(stateDir) {
  const policies = {};
  let rows = 0;
  let text = '';
  try {
    text = readFileSync(join(stateDir, LOG_FILE), 'utf8');
  } catch {
    return { rows, policies };
  }
  for (const line of text.split('\n')) {
    if (!line) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    rows += 1;
    const counts = policies[row.policy] ?? {};
    counts[row.decision] = (counts[row.decision] ?? 0) + 1;
    policies[row.policy] = counts;
  }
  return { rows, policies };
}
