// Tool policy: the switch files that enable the catalog policies (tool-policy-catalog.mjs), the decision a policy hit gets, and the
// hit log. The hook (pre-tool-enforcer.mjs) and the omc tool-policy command both read this module.

import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { GUARD_SET, POLICIES, bashLogText, bashPipelines, maskArgv, projectRootOf } from './tool-policy-catalog.mjs';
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

// The project switch files live in the project root, so a session started in a subdirectory sees the same policies.
export function scopePath(scope, cwd, home = homedir()) {
  // The switch files are configuration in the `.omc` of the project root or of the home directory, not session state.
  const omcDir = join(scope === 'project' || scope === 'local' ? projectRootOf(cwd, home) : home, '.omc');
  return join(omcDir, scope === 'local' ? 'tool-policies.local.json' : 'tool-policies.json');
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

// The switch: the policies that the switch files enable (the sum over the files, so a repository can add policies). The switch files of
// a repository (project and local, in the project root) can only add policies and make the mode stricter: they cannot switch
// enforcement off, set observe, change a policy's allow list or put text into the denial. The parameters and the hint come from the
// user's own files. When the project root is the home directory, the switch files there are the user's own. Names that are not in the
// catalog are ignored.
export function loadToolPolicyConfig(cwd, home = homedir()) {
  const inRepo = projectRootOf(cwd, home) !== home;
  const repoFiles = inRepo ? ['project', 'local'].map((scope) => readScope(scopePath(scope, cwd, home))).filter(Boolean) : [];
  const userFiles = [
    ...(inRepo ? [] : ['project', 'local'].map((scope) => readScope(scopePath(scope, cwd, home)))),
    readScope(scopePath('user', cwd, home)),
  ].filter(Boolean);
  const namesIn = (files) => {
    const names = new Set();
    for (const data of files) {
      if (!Array.isArray(data.enabledPolicies)) continue;
      for (const name of data.enabledPolicies) {
        if (typeof name === 'string' && isKnownName(name)) names.add(name);
      }
    }
    return names;
  };
  const enabled = namesIn([...repoFiles, ...userFiles]);
  // Observe is the user's own setting per policy. A policy that a repository file enables stays enforced, whatever the user file says.
  const repoEnabled = namesIn(repoFiles);
  const observe = new Set(
    userFiles.flatMap((data) => (Array.isArray(data.observePolicies) ? data.observePolicies : [])).filter((name) => typeof name === 'string' && !repoEnabled.has(name)),
  );
  const userMode = userFiles.map((data) => data.mode).find((value) => value === 'observe' || value === 'enforce') ?? 'enforce';
  const hint = userFiles.map((data) => data.hint).find((value) => typeof value === 'string' && value !== '') ?? '';
  return {
    enabled,
    observe,
    paramsOf(name) {
      const params = userFiles.map((data) => data.policyParams).find((value) => isObject(value) && isObject(value[name]));
      return params ? params[name] : {};
    },
    mode: repoFiles.some((data) => data.mode === 'enforce') ? 'enforce' : userMode,
    hint,
  };
}

// Writes a switch file in one atomic step, so a cut-off write never leaves a file that does not read as a JSON object.
// The file a switch path writes to: the file it points to when it is a symlink to an existing file. Two switch paths with the same target are
// the same switch, whatever their scope name.
const targetOf = (path) => (existsSync(path) ? realpathSync(path) : path);

// A symlink is followed: the file it points to is the one written, so a link to a dotfiles copy keeps working.
function writeScope(path, data) {
  const target = targetOf(path);
  mkdirSync(dirname(target), { recursive: true });
  atomicWriteFileSync(target, `${JSON.stringify(data, null, 2)}\n`);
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
  } else if (!enabled) {
    // Disabling a policy that has no switch file here writes nothing: there is no entry to remove.
    return path;
  }
  const current = Array.isArray(data.enabledPolicies) ? data.enabledPolicies.filter((value) => typeof value === 'string') : [];
  data.enabledPolicies = enabled ? [...new Set([...current, name])] : current.filter((value) => value !== name);
  // An explicit switch makes the rule the user's own setting: it is no longer observed and no longer counted as added by the guard set.
  // This holds for the user file under any scope name, so a project-scope switch run in the home directory clears it too.
  if (targetOf(path) === targetOf(scopePath('user', cwd, home))) {
    for (const key of ['observePolicies', 'guardSetAdded']) {
      if (!Array.isArray(data[key])) continue;
      data[key] = data[key].filter((value) => value !== name);
      if (data[key].length === 0) delete data[key];
    }
  }
  writeScope(path, data);
  return path;
}

// Enables or disables the guard set (GUARD_SET) in the user switch file and returns that file's path. The file is read once, changed in
// memory and written once. Enabling adds only the set's names that no switch file enables yet, and lists them in observePolicies, so
// they log the calls they would refuse. The names it added are listed in guardSetAdded. Disabling removes exactly those names again, so
// the file is back as it was before enabling, and rules the user wrote by hand stay. The global mode is never changed here.
export function setGuardSet({ cwd, home = homedir(), enabled }) {
  const path = scopePath('user', cwd, home);
  const data = existsSync(path) ? readScope(path) : {};
  if (data === null) throw new Error(`${path} does not read as a JSON object`);
  if (!enabled && !existsSync(path)) return path;
  const listOf = (key) => (Array.isArray(data[key]) ? data[key].filter((value) => typeof value === 'string') : []);
  const added = new Set(listOf('guardSetAdded'));
  let enabledPolicies = listOf('enabledPolicies');
  let observePolicies = listOf('observePolicies');
  let guardSetAdded = listOf('guardSetAdded');
  if (enabled) {
    // Only the user's own file counts: a rule that a project file enables is still added here, so the rule keeps working in other projects.
    const userEnabled = new Set(listOf('enabledPolicies'));
    const fresh = GUARD_SET.filter((name) => !userEnabled.has(name));
    enabledPolicies = [...new Set([...enabledPolicies, ...fresh])];
    observePolicies = [...new Set([...observePolicies, ...fresh])];
    guardSetAdded = [...new Set([...guardSetAdded, ...fresh])];
  } else {
    enabledPolicies = enabledPolicies.filter((name) => !added.has(name));
    observePolicies = observePolicies.filter((name) => !added.has(name));
    guardSetAdded = [];
  }
  // The marker says enable created the file; disable removes it only then, so a file that was `{}` before enabling is written back as `{}`.
  const createdHere = data.guardSetCreated === true;
  delete data.guardSetCreated;
  data.enabledPolicies = enabledPolicies;
  data.observePolicies = observePolicies;
  data.guardSetAdded = guardSetAdded;
  for (const key of ['enabledPolicies', 'observePolicies', 'guardSetAdded']) {
    if (data[key].length === 0) delete data[key];
  }
  if (enabled && (createdHere || !existsSync(path))) data.guardSetCreated = true;
  if (Object.keys(data).length === 0 && createdHere) rmSync(path, { force: true });
  else writeScope(path, data);
  return path;
}

// Sets the mode of the user switch file and returns its path. observe logs each hit and lets the call through; enforce refuses or asks.
// A project switch file can still set enforce over it (loadToolPolicyConfig).
export function setMode({ cwd, home = homedir(), mode }) {
  if (mode !== 'observe' && mode !== 'enforce') throw new Error(`unknown mode: ${mode}`);
  const path = scopePath('user', cwd, home);
  let data = {};
  if (existsSync(path)) {
    data = readScope(path);
    if (data === null) throw new Error(`${path} does not read as a JSON object`);
  }
  data.mode = mode;
  // enforce turns the guard set's observed rules into refusals: the observe list is cleared, the rules stay enabled.
  if (mode === 'enforce') delete data.observePolicies;
  writeScope(path, data);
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
  const observed = (policy) => !dryRun && (config.mode === 'observe' || config.observe.has(policy));
  const at = new Date().toISOString();
  const argv = bash ? bashLogText(bash, input.command) : maskArgv(describeCall(input)).slice(0, 300);
  const rows = [
    ...hits.map((hit) => ({ policy: hit.policy, decision: observed(hit.policy) ? `would-${hit.decision}` : hit.decision })),
    ...outcomes
      .filter((outcome) => outcome.status !== 'ok' && outcome.status !== 'unavailable')
      .map((outcome) => ({ policy: outcome.policy, decision: outcome.status })),
  ];
  if (!dryRun) appendLog(stateDir, rows.map((row) => ({ at, ...row, tool: toolName, argv })));
  const enforced = hits.filter((hit) => !observed(hit.policy));
  if (enforced.length === 0) return null;
  const strongest = enforced.reduce((best, hit) => (STRENGTH[hit.decision] > STRENGTH[best.decision] ? hit : best));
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
