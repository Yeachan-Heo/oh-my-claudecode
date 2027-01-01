#!/usr/bin/env node
'use strict';
// Wrapper for the `claude` binary: workers of `omc team` (tmux) and nested `claude` calls inside
// provider processes. The lead runs on Claude, workers of the profile roles run on the provider,
// every other role runs on Claude. Start a team with `provider-team`: PATH then starts with a
// directory whose `claude` shim runs this wrapper (OMC picks the binary with `which claude` and
// starts it by absolute path).
//
// Three modes, chosen from the process environment:
//  1. OMC_PROVIDER_SETTINGS_FILE is set (a child process of a provider session, env from --settings): `claude` by name
//     gets the --settings of that session at the end of its arguments (apiKeyHelper, hooks; the last --settings wins).
//  2. OMC_TEAM_WORKER is set (a worker started by omc team): a role listed in the profile runs on the provider: --settings
//     with the provider env and the key helper, the key as ANTHROPIC_AUTH_TOKEN in the process env (not in the file), so a
//     child that inherits the env (absolute-path `claude`, sudo -E) sends the provider key to the provider address and never
//     a subscription token. Without a key the start
//     is aborted with exit 3. Claude roles: provider variables are removed from the env. Without OMC_TEAM_ROLE the role comes from
//     the persistent team state (config.json, then manifest.json); exit 5 when no source names the role.
//     The model of a task team comes from the task itself (see the task model section below), the model and effort of
//     other teams from the profile (worker.model, worker.effort). A Claude role of a profile with accountPool.enabled takes a lease of an
//     account of the pool for the run of the child: gateway transport (the lead's account session passes its keys on) or process transport
//     (the leased account's token in the child environment only, without the gateway variables of an account-session lead; refused with exit 2 when
//     ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY or an apiKeyHelper is set in the environment or in the user or project settings, and when an
//     ANTHROPIC_BASE_URL outside Anthropic is set in the env block of those settings).
//     A limit or a rejected login that the StopFailure hook reports for such a child (rows of accounts/failures.jsonl with this start's
//     worker id) ends the child and starts the session again with --resume on another account (process transport, two resumes per task).
//  3. otherwise: the real `claude` with the arguments unchanged; with a foreign ANTHROPIC_BASE_URL in the env and no provider
//     settings the call is refused (exit 3), because without provider credentials a subscription token would go to that address.
//
// Real binary: OMC_PROVIDER_CLAUDE_BIN, then profile.claudeBinary, then the first `claude` on PATH outside the shim directories.
// Exit codes: 1 integrity failure, 2 bad configuration, 3 no key, no slot or refused, 4 quota gate refusal, 5 role unknown, 6 local model service of the profile not ready (its last stderr lines follow the message),
// 127 no binary or not startable, otherwise the exit code of `claude` (128 + signal number after a signal).
const { appendFileSync, chmodSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, unlinkSync, writeFileSync } = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { homedir } = require('node:os');
const SIGNAL_NUMBERS = require('node:os').constants.signals;
const { dirname, join, resolve } = require('node:path');
const { ProfileError, accountsOf, loadProfile, stateDirOf, statePath, subscriptionNeedsGateway, translatesModels } = require('./lib/profile.cjs');
const { advisorControls, claudeConfigDirEnvOf, configDirOf, executorEnv, isAccountPoolGateway, isForeignProvider, stripProviderEnv, withoutGatewayEnv, withoutVariables } = require('./lib/env.cjs');
const { isInlineJson, subscriptionSettingsRefusal } = require('./lib/subscription-settings.cjs');
const accountsLib = require('./lib/accounts.cjs');
const { keySourcesOf, obtainKey } = require('./lib/key-source.cjs');
const { mask } = require('./lib/redact.cjs');
const settingsLib = require('./lib/settings.cjs');
const instructionsLib = require('./lib/instructions.cjs');
const { acquireSlot, releaseSlot } = require('./lib/slots.cjs');
const { gate } = require('./lib/quota.cjs');
const { proxyDir, resolveEndpoint } = require('./lib/proxy-state.cjs');
const localService = require('./lib/local-service.cjs');
const { failureClass } = require('./lib/failure-class.cjs');
const { baselineFile, compareDigest, gitDigest, markBaselineChecked, sweepBaselines, writeBaseline } = require('./lib/git-integrity.cjs');
const { addNeed } = require('./lib/hook-need.cjs');
const { addRescue } = require('./lib/hook-rescue.cjs');
const { hardenWindowsExeSearch } = require('../lib/windows-search.cjs');

hardenWindowsExeSearch();
const { ACCOUNT_REASONS, FAILURE_CLASSES, TASK_TEAM_RE, WORKER_EVENT_RESULTS: RESULT } = require('./lib/vocab.cjs');

const POINT = 'team-worker';
// Resume of a Claude pool worker: the failure rows of the hook are read every FAILURE_POLL_MS while the child runs. A limit benches the
// account for the next rung of LIMIT_BENCH_MS (the hook carries no reset time), a rejected login for AUTH_REJECTED_BENCH_MS (as the gateway).
const FAILURE_POLL_MS = 2000;
// The time limit of the turn-failed alert of a run that is not resumed (the hook ends itself at 4 s).
const NOT_RESUMED_ALERT_MS = 5000;
const MAX_RESUMES = 2;
const LIMIT_BENCH_MS = [5, 15, 60].map((minutes) => minutes * 60_000);
const AUTH_REJECTED_BENCH_MS = 60 * 60_000;
const RESUME_TEXT = 'Continue the interrupted task.';
const fail = (code, text) => { console.error(`provider-worker: ${mask(text)}`); process.exit(code); };
const argv = process.argv.slice(2);
const self = realpathSync(process.argv[1]);
const env = process.env;

// Modes 1 and 3 do not spawn at once (spawn does not block like spawnSync, so the mode 2 code would run too): they set
// `direct` = { args, env }, and the spawn with its handlers runs at the end of the file when neither mode 1 nor mode 2 applies.
// Signals sent to the wrapper (SIGTERM/SIGINT/SIGHUP) go to the current `claude` child, and the wrapper ends only after it
// (with its exit code or 128 + the signal number). A wrapper killed with SIGKILL passes nothing on and leaves the child orphaned:
// the quota guard ends the tree at STOP.
let direct = null;
let currentChild = null;
// A signal that reaches the wrapper (forwarded to the child, or during an `await` before the spawn when there is no child yet)
// ends the wrapper: no new start attempt, exit code 128 + that signal number.
let interrupted = null;
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, (name) => { interrupted = name; try { if (currentChild) currentChild.kill(name); } catch { /* already ended */ } });
const signalCode = (signal) => 128 + (SIGNAL_NUMBERS[signal] ?? 0);

// The profile when there is one; `null` when no profile is configured at all (the wrapper then passes calls through unchanged).
const tryProfile = () => {
  try { return loadProfile(env); } catch (e) {
    if (e instanceof ProfileError && e.code === 'missing_profile') return null;
    if (e instanceof ProfileError) fail(e.exit, e.message);
    throw e;
  }
};
const noProfile = { claudeBinary: null, shimNames: [], stateDir: null, name: 'none' };
const realBinary = (profile) => {
  const found = settingsLib.resolveClaudeBinary(profile || noProfile, env, self);
  if (!found) fail(127, 'no usable claude binary (set OMC_PROVIDER_CLAUDE_BIN or profile.claudeBinary)');
  return found;
};
const startDirect = () => {
  if (interrupted) process.exit(signalCode(interrupted));
  let invocation;
  try { invocation = settingsLib.starterCommand(direct.binary, direct.args); } catch (e) { fail(127, e.message); }
  const child = spawn(invocation.file, invocation.args, { stdio: 'inherit', env: direct.env });
  currentChild = child;
  child.on('error', (e) => fail(127, `cannot start claude: ${e.code || e.message}`));
  child.on('exit', (code, signal) => process.exit(interrupted ? signalCode(interrupted) : code ?? (signal ? signalCode(signal) : 0)));
};
// --settings goes at the end (before `--` when present): the last value of a repeated option wins, so our settings win over the caller's.
const withSettings = (args, file) => { const k = args.indexOf('--'); return k < 0 ? [...args, '--settings', file] : [...args.slice(0, k), '--settings', file, ...args.slice(k)]; };
// The --settings values of an argument list and the list without them; the options and the `--` terminator are read as the subscription check reads them.
const takeSettings = (args) => {
  const end = args.indexOf('--');
  const head = end < 0 ? args : args.slice(0, end);
  const values = [];
  const rest = [];
  for (let i = 0; i < head.length; i += 1) {
    if (head[i] === '--settings') {
      if (i + 1 < head.length) values.push(head[i + 1]);
      i += 1;
    } else if (head[i].startsWith('--settings=')) values.push(head[i].slice('--settings='.length));
    else rest.push(head[i]);
  }
  return { values, rest: end < 0 ? rest : [...rest, ...args.slice(end)] };
};
const withFlag = (args, name, value) => { const k = args.indexOf('--'); return k < 0 ? [...args, name, value] : [...args.slice(0, k), name, value, ...args.slice(k)]; };

// Mode 1: a nested claude inside a provider process (env of the session inherited, including ANTHROPIC_AUTH_TOKEN with the provider key).
if (env.OMC_PROVIDER_SETTINGS_FILE) {
  const file = env.OMC_PROVIDER_SETTINGS_FILE;
  if (!existsSync(file)) fail(3, 'the settings file of the provider session is missing; the nested claude does not start (a subscription token must not go to the provider address)');
  direct = { binary: realBinary(tryProfile()?.profile), args: withSettings(argv, file), env };
}
// Mode 3: not a worker.
if (!direct && !env.OMC_TEAM_WORKER) {
  if (isForeignProvider(env) || env.OMC_PROVIDER) fail(3, 'a foreign ANTHROPIC_BASE_URL in the env without provider session settings; claude does not start (a subscription token must not go to the provider address)');
  direct = { binary: realBinary(tryProfile()?.profile), args: argv, env };
}

// Mode 2: a worker of omc team.
(async () => {
  if (direct) { startDirect(); return; }
  // An invalid value of a worker setting in the environment makes the profile loader throw. These variables matter only for a provider role
  // (a Claude role never reads them), so the profile is loaded again without them; a provider role is aborted later with an event row:
  // for the model and effort before the key is read, for the session limit at the slot step. An invalid tool-call limit counts as 0 (no limit).
  const TOLERATED = new Set(['OMC_PROVIDER_WORKER_MODEL', 'OMC_PROVIDER_WORKER_EFFORT', 'OMC_PROVIDER_MAX_SESSIONS', 'OMC_PROVIDER_SLOT_WAIT_MS', 'OMC_PROVIDER_MAX_TOOL_CALLS']);
  // The invalid variables are removed from the process environment, so the key helper, the quota read and the child see the same profile as this process.
  const badEnv = new Set();
  let loadedProfile;
  for (;;) {
    try { loadedProfile = loadProfile(env); break; } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      if (e.code === 'missing_profile') {
        // Plain Claude only for an installation that is not configured at all: no profiles file and no profile named in OMC_PROVIDER_PROFILE.
        // Every other missing_profile is a selection error (a profile named by OMC_PROVIDER_PROFILE or defaultProfile that is not defined, or
        // several profiles and no choice): launching Claude would bypass the credential, quota and session checks of the provider that was chosen.
        if (!e.unconfigured || String(env.OMC_PROVIDER_PROFILE || '').trim()) fail(e.exit, e.message);
        loadedProfile = null;
        break;
      }
      const name = e.code === 'bad_field' ? (/\b(OMC_PROVIDER_[A-Z_]+)\b/.exec(e.message) || [])[1] : null;
      if (!name || !TOLERATED.has(name) || !(name in env)) fail(e.exit, e.message);
      badEnv.add(name);
      delete env[name];
    }
  }
  if (!loadedProfile) { // no profile at all: nothing to switch, the worker runs as plain Claude
    if (isForeignProvider(env)) fail(3, 'a foreign ANTHROPIC_BASE_URL in the env and no provider profile; claude does not start (a subscription token must not go to the provider address)');
    direct = { binary: realBinary(null), args: argv, env };
    startDirect();
    return;
  }
  const { profile } = loadedProfile;
  const binary = realBinary(profile);
  const home = env.HOME || homedir();
  let role = env.OMC_TEAM_ROLE || '';
  let roleSource = role ? 'env' : null; // env, config or manifest: the field role_source of the event row
  const [team, name] = String(env.OMC_TEAM_WORKER).split('/');
  const stateDir = stateDirOf(profile, env);
  const record = (row) => { try { mkdirSync(stateDir, { recursive: true, mode: 0o700 }); appendFileSync(join(stateDir, 'workers.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), point: POINT, ...row })}\n`, { encoding: 'utf8', mode: 0o600 }); } catch { /* a missing log does not stop the start */ } };
  // Recovery of OMC builds the worker env without the role, so a recovered provider worker would silently start as Claude.
  // The role comes from the persistent team state: <OMC_TEAM_STATE_ROOT>/config.json, and without a role there manifest.json
  // (the workers[] entry whose name equals the worker name, field role). Exit 5 when OMC_TEAM_WORKER and OMC_TEAM_STATE_ROOT are set
  // but no source names the role and no file has an entry for the worker: OMC writes config.json with the worker entry before it starts
  // the pane, so a missing entry means a real missing role, not a false alarm.
  if (!role && env.OMC_TEAM_STATE_ROOT) {
    const entryFrom = (file) => {
      try {
        const data = JSON.parse(readFileSync(file, 'utf8'));
        const entries = Array.isArray(data && data.workers) ? data.workers : [];
        return { readable: true, entry: entries.find((w) => w && typeof w === 'object' && w.name === name) || null };
      } catch { return { readable: false, entry: null }; }
    };
    const roleOf = (entry) => (entry && typeof entry.role === 'string' && entry.role ? entry.role : null);
    const config = entryFrom(join(env.OMC_TEAM_STATE_ROOT, 'config.json'));
    const manifest = roleOf(config.entry) ? null : entryFrom(join(env.OMC_TEAM_STATE_ROOT, 'manifest.json'));
    const fromConfig = roleOf(config.entry);
    const fromManifest = manifest ? roleOf(manifest.entry) : null;
    if (fromConfig) { role = fromConfig; roleSource = 'config'; } else if (fromManifest) { role = fromManifest; roleSource = 'manifest'; } else if (!config.entry && !(manifest && manifest.entry)) {
      record({ role: null, name: env.OMC_TEAM_WORKER, team, provider: null, session_id: null, role_source: null, result: RESULT.ABORTED_NO_ROLE });
      fail(5, 'worker role unknown: no OMC_TEAM_ROLE and no entry in the team state');
    }
  }
  // A role taken from the team state is not copied into OMC_TEAM_ROLE: that variable is the explicit role only (the PreToolUse guard reads it),
  // and a role from the state may be one the task text routed, not one the task named.
  const onProvider = profile.roles.includes(role);
  // A Claude role of a profile with the account pool takes part in the pool; a provider role never does.
  const poolWorker = !onProvider && profile.accountPool.enabled;
  const maxToolCalls = profile.worker.maxToolCalls;
  const provider = onProvider ? profile.name : 'claude';
  // The variable of an `env` key source of any account reaches every pane, because provider-team forwards it so that a provider role can read the key;
  // the roles that stay on Claude must not keep it (the key stays away from them). A provider role gets the key only as ANTHROPIC_AUTH_TOKEN, from the allow-list env.
  const keyVariables = accountsOf(profile).map((entry) => entry.key.env).filter(Boolean);
  const childEnvFor = (authToken) => (onProvider ? executorEnv(env, { explicit: { ANTHROPIC_AUTH_TOKEN: authToken }, profile }) : withoutVariables(isForeignProvider(env) ? stripProviderEnv(env) : env, keyVariables));
  // The config directory of the CHILD (its user settings, its transcripts, its user instruction file), judged on the environment the
  // child is given, not on the wrapper own: the allow-list of a provider worker drops CLAUDE_CONFIG_DIR unless the profile passes it
  // through, and a pre-read from a directory the child does not load would judge other rules than the ones that bind it.
  const configDir = configDirOf(childEnvFor(undefined), home);
  const helperPath = join(__dirname, 'provider-key-helper.cjs');
  const advisorFile = join(dirname(self), 'provider-advisor.cjs');
  const advisorPresent = existsSync(advisorFile);
  // The worker shims live in their own directory so the advisor shim does not reach provider sessions started by the launcher.
  const shimEnv = { ...env, OMC_PROVIDER_SHIM_DIR: env.OMC_PROVIDER_SHIM_DIR || settingsLib.shimDir(profile, env, 'worker') };
  const ruleFile = profile.worker.ruleFile || join(__dirname, '..', '..', 'templates', 'provider', 'worker-rule.md');
  const rule = (() => { try { return readFileSync(ruleFile, 'utf8').trim(); } catch { return ''; } })();

  // A provider role has a fixed model and effort (profile.worker.*); a value outside the allowed shape aborts the start before the key is read, with an event row.
  const fixedOk = (v) => /^[A-Za-z0-9][A-Za-z0-9._\-[\]]*$/.test(v.model) && ['low', 'medium', 'high', 'xhigh', 'max'].includes(v.effort);
  if (onProvider && (badEnv.has('OMC_PROVIDER_WORKER_MODEL') || badEnv.has('OMC_PROVIDER_WORKER_EFFORT') || !fixedOk({ model: profile.worker.model, effort: profile.worker.effort }))) {
    record({ role: `worker-${role}`, name: env.OMC_TEAM_WORKER, provider, result: RESULT.ABORTED_BAD_CONFIG, session_id: null });
    fail(2, 'the worker model or effort of the profile has a value that is not allowed; worker start aborted');
  }
  // Working directory of the worker: OMC_TEAM_WORKER_CWD (set for teams with a worktree), otherwise
  // the process cwd (a team without worktrees). The pane runs there, so it is also the directory the
  // project settings and the project instructions are read from.
  const gitCwd = env.OMC_TEAM_WORKER_CWD || process.cwd();
  // Resume of the caller: judged on the option prefix before `--` like every caller option; the
  // suffix behind `--` is the positional task text and its words are never flags.
  const callerEnd = argv.indexOf('--');
  const resume = (callerEnd < 0 ? argv : argv.slice(0, callerEnd)).some((a) => ['--resume', '-r', '--continue', '-c', '--session-id'].includes(a) || a.startsWith('--resume=') || a.startsWith('--session-id='));
  let sessionId = resume ? null : randomUUID();
  // One basis for every event row of this start (the refusals before the spawn and the start row):
  // the identity fields are fixed here, before the first refusal can happen.
  const baseRow = { role: `worker-${role}`, name: env.OMC_TEAM_WORKER, team, provider, session_id: sessionId, role_source: roleSource };
  if (onProvider && env.OMC_TEAM_PR_FLOW === '1') {
    record({ ...baseRow, session_id: null, result: RESULT.ABORTED_BAD_CONFIG, reason: 'OMC_TEAM_PR_FLOW=1 is not supported for provider workers: the provider bash guard blocks git push' });
    fail(2, 'PR flow is not supported for provider workers: the provider bash guard blocks git push; worker start aborted');
  }
  // Project settings of the worker directory, read before the key and the quota gate: what restricts
  // only is carried into the settings copy (addProjectRestrictions below); the host itself loads no
  // project settings (--setting-sources user in workerArgs). A file that cannot be read, is not JSON
  // or is not an object aborts the start here, with an event row that names the failure. What a file
  // holds beyond the carried rules (every hook group, never carried) leaves one stderr line per file (the count also
  // goes into the start row), so nothing of the file disappears without a trace.
  let projectRestrictions = null;
  let instructionRead = null; // the instruction entries for a provider role, read below; null for a Claude role
  if (onProvider) {
    try { projectRestrictions = settingsLib.projectRestrictions(settingsLib.projectSettingSources(gitCwd), gitCwd); }
    catch (e) { record({ ...baseRow, session_id: null, result: RESULT.ABORTED_PROJECT_SETTINGS, reason: String((e && e.message) || e).slice(0, 200) }); fail(2, `${e && e.message || e}; worker start aborted`); }
    for (const s of projectRestrictions.skipped) console.error(`provider-worker: project settings file ${mask(s.file)}: ${s.rules} permission rule(s) and ${s.hooks} hook group(s) not carried (only deny and ask rules are carried; put allow rules and hooks in the user settings or the profile if the worker needs them)`);
  }
  // The Read deny and ask rules of every settings source: the carried project rules (as written, with
  // their file), the user settings file (the child runs with
  // --setting-sources user, so the host judges its rules at tool time) and the host managed settings
  // files (the base file and the managed-settings.d drop-ins; the host applies them above every other
  // level and --setting-sources user does not switch them off). With a rule in any source the instruction pre-read reads no import, and carries a chain
  // file only when no Read rule can cover it by the segment test (readRuleCovers in instructions.cjs). A missing file
  // holds none; a file that cannot be judged refuses the start like a project settings file that
  // cannot be judged. The managed base path is the documented one per system, or
  // OMC_PROVIDER_MANAGED_SETTINGS_FILE for a test or an installation; its managed-settings.d siblings count too.
  let readRules = [];
  if (onProvider) {
    try {
      readRules = [
        ...projectRestrictions.read,
        ...settingsLib.settingsReadRules(join(configDir, 'settings.json'), 'user'),
        ...settingsLib.managedSettingsFiles(env).flatMap((file) => settingsLib.settingsReadRules(file, 'managed')),
      ];
    } catch (e) { record({ ...baseRow, session_id: null, result: RESULT.ABORTED_PROJECT_SETTINGS, reason: String((e && e.message) || e).slice(0, 200) }); fail(2, `${e && e.message || e}; worker start aborted`); }
  }
  let endpoint; let token;
  if (onProvider) {
    try { endpoint = resolveEndpoint(profile, env, 'worker'); } catch (e) { if (e instanceof ProfileError) fail(e.exit, `${e.message}; worker start aborted`); throw e; }
    // A subscription account is never written into a settings copy, and a translated model is answered only through the gateway:
    // without a running gateway the start ends before any key is read.
    const gateway = subscriptionNeedsGateway(profile);
    // The account pool's fallback profile takes over the worker when the main one runs out (provider-proxy.mjs toFallback). Only the main
    // profile decides whether the start needs the gateway. A broken fallback is reported on stderr with its role and the fix that clears it. Without a
    // running gateway the worker starts without it; with one, the gateway may still use the copy it read at its start, and the warning says so. A translated fallback is reported the same way.
    let fallback = null;
    if (profile.accountPool?.fallbackProfile) {
      const fallbackName = profile.accountPool.fallbackProfile;
      try { fallback = loadProfile(env, { name: fallbackName, file: profile.file }).profile; } catch (e) {
        if (!(e instanceof ProfileError)) throw e;
        const text = `fallback profile "${fallbackName}" (fallback of "${profile.name}") is unusable: ${e.message}`;
        const fix = `fix profile "${fallbackName}" or remove accountPool.fallbackProfile`;
        const note = endpoint.viaProxy
          ? `the worker goes on, but the running gateway may still use the copy of "${fallbackName}" it read at its start; ${fix}, then stop and start the gateway`
          : `the worker starts without it; ${fix}`;
        console.error(`provider-worker: ${mask(`${text}; ${note}.`)}`);
      }
    }
    if (fallback && !endpoint.viaProxy && translatesModels(fallback)) console.error(`provider-worker: fallback profile "${fallback.name}" (fallback of "${profile.name}") translates its models (wireApi): it is used only through the account gateway, which is not running; the worker starts without it`);
    if (!endpoint.viaProxy && (gateway || translatesModels(profile))) {
      const reason = gateway
        ? 'the profile has a subscription account (oauth-token): it starts only through the account gateway; worker start aborted'
        : 'the profile translates its models (wireApi): it starts only through the account gateway, which is not running; worker start aborted';
      record({ ...baseRow, session_id: null, result: RESULT.ABORTED_BAD_CONFIG, reason });
      fail(3, reason);
    }
    const read = settingsLib.readKey(profile, env, helperPath);
    if (read.error) { record({ role: `worker-${role}`, name: env.OMC_TEAM_WORKER, provider, result: RESULT.ABORTED_NO_KEY, session_id: null }); fail(3, read.error); }
    // Quota gate before the start of a provider worker: refusal with exit 4, no fallback to Claude, an event row as for a missing key.
    // The gate always uses the real key from the helper, also at a running proxy: the quota endpoint is called directly, the proxy serves only the worker session.
    const verdict = await gate(profile, env, read.key);
    if (verdict.refuse) { record({ role: `worker-${role}`, name: env.OMC_TEAM_WORKER, provider, result: RESULT.ABORTED_QUOTA, session_id: null }); fail(4, verdict.message); }
    token = endpoint.viaProxy ? endpoint.clientToken : read.key; // at a running proxy the client token (the real key stays with the proxy); otherwise the key
  }

  // Strips a caller flag with its value from the option prefix before `--`; the suffix behind `--`
  // is the positional task text of the caller and is never touched.
  const strip = (args, flag) => { const end = args.indexOf('--'); const k = (end < 0 ? args : args.slice(0, end)).indexOf(flag); if (k >= 0) args.splice(k, 2); return args; };
  // Provider role: argv without --dangerously-skip-permissions (OMC adds it), with an explicit tool list, dontAsk mode and the git rule in
  // --append-system-prompt; --disallowedTools AskUserQuestion goes before `--` (defence in depth next to the AskUserQuestion hook: a provider worker never asks a human).
  let base = onProvider ? withFlag(settingsLib.workerArgs([...argv], profile), '--disallowedTools', 'AskUserQuestion') : [...argv];
  if (sessionId) base = withFlag(base, '--session-id', sessionId);
  // No MCP for a provider worker (profile.worker.mcp = none): --strict-mcp-config with an empty --mcp-config, before `--` and only without an own --mcp-config of the caller.
  const beforeDashes = (() => { const k = base.indexOf('--'); return k < 0 ? base : base.slice(0, k); })();
  const noMcp = !onProvider || profile.worker.mcp !== 'none' || beforeDashes.includes('--mcp-config') || beforeDashes.some((a) => a.startsWith('--mcp-config=')) ? [] : ['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'];
  base.unshift(...noMcp);
  if (onProvider) {
    const dir = statePath(profile, env, 'worker-settings');
    // The channel is decided before the gitignore probe: the caller's own --append-system-prompt-file
    // selects the fallback road, where the wrapper writes no append file of its own, so a path this
    // start never writes must not refuse it (the append files of other, file-road starts are judged
    // by those starts, with their own real names).
    const fileChannel = !beforeDashes.some((a) => a === '--append-system-prompt-file' || a.startsWith('--append-system-prompt-file='));
    // The files this start writes must not land inside a work tree that git does not ignore: such a
    // file sits in the tree ready for a commit. The start is refused before anything is written
    // there, and the probe judges the exact names of this start: the worker name is part of both
    // names, so ignore rules that match only a probe-shaped name must refuse the start instead of
    // waving it through while the real files stay unignored.
    const stem = String(env.OMC_TEAM_WORKER).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40);
    const settingsFile = join(dir, `worker-${stem}-${Date.now()}-${randomUUID().slice(0, 8)}.json`);
    const promptFile = join(dir, `worker-prompt-${stem}-${Date.now()}-${randomUUID().slice(0, 8)}.txt`);
    const probed = fileChannel ? [settingsFile, promptFile] : [settingsFile];
    const inTree = settingsLib.unignoredInWorkTree(probed, gitCwd);
    if (inTree) {
      const what = fileChannel ? 'the settings copy or the system-prompt append file' : 'the settings copy';
      const message = `the state directory ${dir} lies inside the work tree ${inTree} and git does not ignore it there, so ${what} could be committed; keep the state directory outside the work tree or ignored by git`;
      record({ ...baseRow, session_id: null, result: RESULT.ABORTED_BAD_CONFIG, reason: message });
      fail(2, `${message}; worker start aborted`);
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    settingsLib.sweepCopies(dir);
    const file = settingsFile;
    // No key in the file: it goes only into the process env (ANTHROPIC_AUTH_TOKEN), so no apiKeyHelper either.
    const settings = settingsLib.addProvider({}, {
      profile,
      baseUrl: endpoint.baseUrl,
      helperPath,
      env: shimEnv,
      file,
      target: self,
      guardPath: join(__dirname, 'provider-bash-guard.cjs'),
      keyInProcessEnv: true,
      executor: true,
      extraShims: advisorPresent ? { [profile.advisor.commandName]: advisorFile } : {},
      proxyPort: endpoint.viaProxy ? new URL(endpoint.baseUrl).port : undefined,
    });
    // Subagents of a provider worker run on the subagent model of the profile, and without Jev unless the profile keeps it on.
    const aliasId = (alias) => (profile.models[alias] && profile.models[alias].id) || null;
    const subagent = profile.subagentModel ? (aliasId(profile.subagentModel) || profile.subagentModel) : aliasId(profile.models.haiku ? 'haiku' : profile.models.default);
    Object.assign(settings.env, { ...(subagent ? { CLAUDE_CODE_SUBAGENT_MODEL: subagent } : {}), ...(profile.worker.disableJev ? { OMC_JEV: 'off' } : {}), OMC_PROVIDER_ADVISOR_COMMAND: profile.advisor.commandName });
    // The advisor controls of the lead (switches, protocol, limits, caps) pass the executor env filter only through the settings env block.
    Object.assign(settings.env, advisorControls(env, (variable) => console.error(`provider-worker: ${variable} is not passed to the advisor (an invalid value, a relative path, or the final protocol, which stays with the lead)`)));
    // The advisor and the rescue hook in the session load the profile like the wrapper does, so they find the profiles file the wrapper used (a path, no secret).
    if (typeof profile.file === 'string' && profile.file) settings.env.OMC_PROVIDER_PROFILES_FILE = profile.file;
    // Hook for AskUserQuestion (always a denial with NEED:; the tool-call counter when a limit is set or the team is a task team) and the limit in the settings env block.
    addNeed(settings, { script: join(__dirname, 'provider-hook-need.cjs'), counter: maxToolCalls > 0 || TASK_TEAM_RE.test(team) });
    if (maxToolCalls > 0) Object.assign(settings.env, { OMC_PROVIDER_MAX_TOOL_CALLS: String(maxToolCalls) });
    // Rescue hooks (no registration when off); the task id from the team name and the parameters go to the settings env block. The profile values apply unless the environment sets them.
    const rescueEnv = { ...env };
    for (const [variable, value] of [['OMC_PROVIDER_RESCUE', profile.rescue.mode], ['OMC_PROVIDER_RESCUE_THRESHOLD', String(profile.rescue.threshold)], ['OMC_PROVIDER_RESCUE_ADVISOR_LIMIT', String(profile.rescue.advisorLimit)]]) {
      if (!rescueEnv[variable]) rescueEnv[variable] = value;
    }
    addRescue(settings, { env: rescueEnv, team, script: join(__dirname, 'provider-hook-rescue.cjs'), profile });
    // What restricts only, from the project settings read above: the rules after the rules of the
    // worker. Hooks of the project files are not carried. A copy without any restriction in the
    // project files stays as it was.
    settingsLib.addProjectRestrictions(settings, projectRestrictions);
    writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    chmodSync(file, 0o600);
    base = withSettings(base, file);
    // The caller text is absorbed before the instructions are read: on the fallback road its bytes
    // shrink the execve budget of the instructions (the caller text, the instruction sections and
    // the worker rule must fit into ONE execve argument together), on the file road it fixes the
    // head of the append file. Every occurrence of the caller text is absorbed, not only the first
    // of each spelling: two plain flags would otherwise leave one value behind in argv (the two
    // options cannot be given together), and on the fallback road the last value would win while
    // the first text vanishes. The scan stays inside the option prefix before `--`: the suffix
    // behind `--` is the positional task text that workerArgs keeps as it is, so an
    // --append-system-prompt there belongs to the text of the task, not to the host, and absorbing
    // it would delete the arguments and rewrite the task of the caller. One scan in argv order,
    // both spellings at once: the fragments reach the append in the order the caller wrote them,
    // whatever way each flag is spelled (two loops by spelling absorbed a spaced value before an
    // equals value written before it and the append held the fragments reversed).
    let append = '';
    const absorb = (text) => { append = append ? `${append}\n${text}` : text; };
    const dashes = base.indexOf('--');
    const options = dashes < 0 ? base : base.slice(0, dashes);
    const afterDashes = dashes < 0 ? [] : base.slice(dashes);
    for (let k = 0; k < options.length;) {
      const arg = options[k];
      if (arg === '--append-system-prompt' && typeof options[k + 1] === 'string') { absorb(options[k + 1]); options.splice(k, 2); continue; }
      if (typeof arg === 'string' && arg.startsWith('--append-system-prompt=')) { absorb(arg.slice('--append-system-prompt='.length)); options.splice(k, 1); continue; }
      k += 1;
    }
    base = [...options, ...afterDashes];
    // Project instructions of the working directory, read here because a Read deny or ask rule in
    // any settings source (readRules above) keeps the pre-read from reading the imports of the
    // instruction files and from carrying a chain file that a Read rule may cover or that is
    // reached through a link: it cannot confirm a read the rules protect, so it refuses what it
    // cannot prove (each such file leaves one line that says why and what to do). The channel decides
    // the budget: the file road has its own wider total budget, the fallback road runs under the
    // execve byte budget with the bytes of the caller text already subtracted from it. An
    // instruction file never refuses the start: every refusal is one stderr line.
    // The worker rule joins the append after the instructions (only with the advisor present), so
    // its bytes come off the budget before the instructions are read: the budget is the smaller of
    // the instruction cap (TOTAL_LIMIT_ARG, which keeps room for the rest of the starter appends)
    // and what the one execve argument holds after the caller text, the rule and the two newline
    // separators of the parts, all in bytes of UTF-8.
    const callerBytes = Buffer.byteLength(append, 'utf8');
    const ruleBytes = rule && advisorPresent ? Buffer.byteLength(rule, 'utf8') : 0;
    const instructionBudget = Math.max(0, Math.min(instructionsLib.TOTAL_LIMIT_ARG, instructionsLib.ARG_BYTE_LIMIT - ruleBytes - 2) - Buffer.byteLength(append, 'utf8'));
    try {
      instructionRead = instructionsLib.projectInstructions(gitCwd, {
        home,
        configDir,
        totalLimit: fileChannel ? instructionsLib.TOTAL_LIMIT_FILE : instructionBudget,
        readRules,
      });
    } catch (e) {
      // The reading itself failed (a failure the per-file guard could not contain): no instruction is carried, never a partial or unjudged one.
      instructionRead = { entries: [], warnings: [`project instructions could not be read (${(e && e.code) || 'error'}); none carried; check that the working directory and its instruction files are readable and start the worker again`] };
    }
    for (const warning of instructionRead.warnings) console.error(`provider-worker: ${mask(warning)}`);
    // The whole append of the worker goes into ONE channel. File channel (the default): the append
    // (the caller text first, with the git rule already inside it, then the instructions and the
    // worker rule) is written into one file in the worker-settings directory (mode 600, swept with
    // the copies) and the argv gets --append-system-prompt-file <file>. Fallback (the caller passed
    // their own --append-system-prompt-file; the two options cannot be given together): the append
    // goes as one --append-system-prompt argument, and the instructions ran under the execve byte
    // budget less the caller text, so caller text, instructions and worker rule stay inside one
    // argument. No append at all: no flag.
    if (instructionRead.entries.length) absorb(instructionsLib.instructionsText(instructionRead.entries));
    if (rule && advisorPresent) absorb(rule);
    // The final guard of the fallback road: whatever the parts sum to, an argument over the execve
    // bound is refused here with the sizes, never left to fail as E2BIG at the spawn (a worker rule
    // file or a caller text that alone exceeds the bound, a sum the budget could not keep under it).
    if (!fileChannel && Buffer.byteLength(append, 'utf8') > instructionsLib.ARG_BYTE_LIMIT) {
      const message = `the system-prompt append is ${Buffer.byteLength(append, 'utf8')} bytes (the caller text ${callerBytes}, the worker rule ${ruleBytes}) and one execve argument holds ${instructionsLib.ARG_BYTE_LIMIT}; shorten the caller append text or the worker rule file, or drop the own --append-system-prompt-file so the append goes through a file`;
      record({ ...baseRow, session_id: null, result: RESULT.ABORTED_BAD_CONFIG, reason: message });
      fail(2, `${message}; worker start aborted`);
    }
    if (append) {
      if (fileChannel) {
        // An unwritable append file refuses the start with a readable line: the worker never starts without its append.
        try { writeFileSync(promptFile, append, { encoding: 'utf8', mode: 0o600, flag: 'wx' }); } catch (e) {
          const message = `the append file ${promptFile} cannot be written (${(e && e.code) || 'error'})`;
          record({ ...baseRow, session_id: null, result: RESULT.ABORTED_BAD_CONFIG, reason: message });
          fail(2, `${message}; the worker must not start without the system-prompt append; worker start aborted`);
        }
        chmodSync(promptFile, 0o600);
        base = withFlag(base, '--append-system-prompt-file', promptFile);
      } else {
        base = withFlag(base, '--append-system-prompt', append);
      }
    }
  }
  // The model of one task. A task team is `ptask-<id>`: that check comes before every source, so an ambient
  // OMC_PROVIDER_TASK_MODEL (a shell export forwarded into the panes by the env passthrough of provider-team) never
  // reaches a team that is not a task team. Inside a task team the sources are: the pane environment
  // (OMC_PROVIDER_TASK_MODEL, set by provider-task _start and delivered through the env passthrough of provider-team),
  // then the `model` field of the task record <stateDir>/tasks/<id>.json, then the file provider-task-model.json in the
  // team state (OMC_TEAM_STATE_ROOT, written by _start), then worker.model of the profile. The environment of a
  // recovered pane is rebuilt from the getWorkerEnv allowlist, which carries neither OMC_PROVIDER_TASK_MODEL nor a
  // state directory override, so for a task started with an override the record lookup reads the default state
  // directory and misses; the team state file is the source that survives recovery. A value with a bad shape is
  // ignored (start and _start validate the name, the files win). Only provider roles are switched; a Claude role never
  // reads the value.
  const taskModel = (() => {
    if (!onProvider) return null;
    const m = TASK_TEAM_RE.exec(String(team || ''));
    const id = m ? m[1] : null;
    if (!id) return null;
    const shape = (v) => Boolean(v) && /^[A-Za-z0-9][A-Za-z0-9._\-[\]]*$/.test(v);
    const fromEnv = typeof env.OMC_PROVIDER_TASK_MODEL === 'string' ? env.OMC_PROVIDER_TASK_MODEL.trim() : '';
    if (shape(fromEnv)) return { value: fromEnv, source: 'env' };
    let fromRecord = '';
    try {
      const record = JSON.parse(readFileSync(join(statePath(profile, env, 'tasks'), `${id}.json`), 'utf8'));
      fromRecord = record && typeof record.model === 'string' ? record.model.trim() : '';
    } catch { fromRecord = ''; } // no record here: a state directory override the env does not carry, or none at all
    if (shape(fromRecord)) return { value: fromRecord, source: 'record' };
    if (!env.OMC_TEAM_STATE_ROOT) return null;
    try {
      const saved = JSON.parse(readFileSync(join(env.OMC_TEAM_STATE_ROOT, 'provider-task-model.json'), 'utf8'));
      const fromTeam = saved && typeof saved.model === 'string' ? saved.model.trim() : '';
      return shape(fromTeam) ? { value: fromTeam, source: 'team_state' } : null;
    } catch { return null; }
  })();
  let finalArgs = [...base];
  if (onProvider) {
    strip(finalArgs, '--model'); finalArgs = withFlag(finalArgs, '--model', (taskModel && taskModel.value) || profile.worker.model);
    strip(finalArgs, '--effort'); finalArgs = withFlag(finalArgs, '--effort', profile.worker.effort);
  }
  // Claude role of a profile with the account pool (see poolWorker). Gateway transport: the lead runs as an account session, so the seven gateway
  // keys reach this worker through the environment (the worker allow-list), and the account lease only records which account the worker takes.
  // Process transport: the token of the leased account goes into the child environment only (CLAUDE_CODE_OAUTH_TOKEN), with the scrub switch.
  // Both: the scrub switch and OMC_CLAUDE_CONFIG_DIR (the scrub drops CLAUDE_CONFIG_DIR, so hooks of the child read the lead's directory).
  // The lease is held while the child runs and released after it ends; a lease whose process is gone counts for nothing at the next choice.
  // The pool facts of this start: the transport, the state directory of the accounts (where the hook writes failures.jsonl) and the worker id
  // that the hook copies into its rows (OMC_ACCOUNTS_WORKER_ID of the child).
  const poolTransport = poolWorker ? profile.accountPool.transport : null;
  const accountsStateDir = poolWorker ? statePath(profile, env, 'accounts') : null;
  const accountsWorkerId = randomUUID();
  let accountLease = null; // { owner, account } from the lease until its release
  // The settings copy of this start (the guard hook and the caller's own --settings): removed when a refusal ends the start and after the last child has ended.
  let settingsCopy = null;
  const removeSettingsCopy = () => { if (!settingsCopy) return; try { unlinkSync(settingsCopy); } catch { /* already gone */ } settingsCopy = null; };
  const poolEnv = {};
  const releaseOwner = (owner) => {
    try { accountsLib.releaseLease(profile, env, { owner }); } catch { /* a lease of a process that has ended is dropped by the next choice */ }
  };
  const releaseAccount = () => {
    if (!accountLease) return;
    releaseOwner(accountLease.owner);
    accountLease = null;
  };
  // Leases an account for a run of the child: the account with the fewest leases (accounts.cjs lease), and for the process transport the key of that
  // account is read here too. Nothing is changed for a run yet: the caller decides when the lease starts to be used (useLease). Returns
  // { ok: true, lease: { owner, account, token } } or { ok: false, message, result }; the caller refuses the start or leaves a limited child alone.
  const leaseNext = () => {
    const owner = randomUUID();
    let leased;
    try { leased = accountsLib.lease(profile, env, { owner, pid: process.pid }); } catch (e) {
      if (!(e instanceof accountsLib.AccountsError)) throw e;
      return { ok: false, message: `the account pool state cannot be used: ${e.message}`, result: RESULT.ABORTED_NO_ACCOUNT };
    }
    if (!leased.ok) {
      const reset = leased.resetAt ? `; the first reset is at ${new Date(leased.resetAt).toISOString()}` : '';
      return { ok: false, message: `the account pool has no free account for this worker${reset}`, result: RESULT.ABORTED_NO_ACCOUNT };
    }
    const lease = { owner, account: leased.account, token: null };
    if (poolTransport === 'process') {
      const entry = accountsOf(profile).find((item) => item.id === leased.account);
      const read = obtainKey(keySourcesOf(entry.key), env);
      if (!read.key) {
        releaseOwner(owner);
        return { ok: false, message: mask(read.error), result: RESULT.ABORTED_NO_KEY };
      }
      lease.token = read.key;
    }
    return { ok: true, lease };
  };
  // The lease that the next run of the child uses: its token goes into poolEnv (process transport). The previous lease is released by the caller.
  const useLease = (lease) => {
    accountLease = lease;
    if (poolTransport === 'process') poolEnv.CLAUDE_CODE_OAUTH_TOKEN = lease.token;
  };
  // The account of the first run of the start: leaseNext, then useLease. Returns { ok: true, account } or the refusal of leaseNext.
  const takeAccount = () => {
    const taken = leaseNext();
    if (!taken.ok) return taken;
    useLease(taken.lease);
    return { ok: true, account: taken.lease.account };
  };
  if (poolWorker) {
    const refuse = (message, result, code) => {
      removeSettingsCopy();
      record({ ...baseRow, session_id: null, result, reason: message });
      fail(code, `${message}; worker start aborted`);
    };
    if (poolTransport === 'gateway' && !isAccountPoolGateway(env)) {
      refuse('the account pool is on for this profile, so a Claude worker starts only through the account gateway: the lead must run as an account session (provider-accounts-launch)', RESULT.ABORTED_BAD_CONFIG, 3);
    }
    if (poolTransport === 'process') {
      const filled = (name) => typeof env[name] === 'string' && env[name].trim() !== '';
      const credential = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'].find(filled);
      if (credential) refuse(`${credential} is set in the environment and would take precedence over the account token of the process transport`, RESULT.ABORTED_BAD_CONFIG, 2);
      // The settings sources of the child (user, local, project and the --settings values of its arguments) must not take the token away.
      const refusal = subscriptionSettingsRefusal({ configDir, projectDir: gitCwd, settingsArgs: finalArgs });
      if (refusal) refuse(refusal, RESULT.ABORTED_BAD_CONFIG, 2);
    }
    // The guard hook of this worker, in a copy of its settings (the account marker sits in the hook command only). The caller's own --settings
    // stays in the copy: claude keeps the last --settings, so the copy replaces every one of the arguments and carries their last value.
    const caller = takeSettings(finalArgs);
    let callerSettings = {};
    if (caller.values.length > 0) {
      const value = caller.values[caller.values.length - 1];
      try {
        // A byte order mark and a file without text are read as the subscription check reads them.
        const text = (isInlineJson(value) ? value : readFileSync(resolve(gitCwd, value), 'utf8')).replace(/^\uFEFF/, '');
        if (text.trim() !== '') callerSettings = JSON.parse(text);
      } catch (e) {
        refuse(`the --settings of the arguments cannot be read for the account guard (${(e && e.code) || 'invalid JSON'})`, RESULT.ABORTED_BAD_CONFIG, 2);
      }
    }
    const copyDir = statePath(profile, env, 'worker-settings');
    const copyFile = join(copyDir, `worker-account-${Date.now()}-${randomUUID().slice(0, 8)}.json`);
    const copyInTree = settingsLib.unignoredInWorkTree([copyFile], gitCwd);
    if (copyInTree) refuse(`the state directory ${copyDir} lies inside the work tree ${copyInTree} and git does not ignore it there, so the settings copy could be committed; keep the state directory outside the work tree or ignored by git`, RESULT.ABORTED_BAD_CONFIG, 2);
    mkdirSync(copyDir, { recursive: true, mode: 0o700 });
    settingsLib.sweepCopies(copyDir);
    settingsLib.writeSettingsCopy(copyFile, settingsLib.accountWorkerSettings(callerSettings, { guardPath: join(__dirname, 'provider-bash-guard.cjs'), profile, accountsDir: accountsStateDir, proxyDir: proxyDir(profile, env) }));
    settingsCopy = copyFile;
    finalArgs = withSettings(caller.rest, copyFile);
    const taken = takeAccount();
    if (!taken.ok) refuse(taken.message, taken.result, 3);
    poolEnv.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = '1';
    // CLAUDE_CONFIG_DIR only when the child's environment names a directory (claudeConfigDirEnvOf); OMC_CLAUDE_CONFIG_DIR always carries the directory.
    Object.assign(poolEnv, claudeConfigDirEnvOf(childEnvFor(undefined), home));
    poolEnv.OMC_CLAUDE_CONFIG_DIR = configDir;
    poolEnv.OMC_ACCOUNTS_STATE_DIR = accountsStateDir;
    poolEnv.OMC_ACCOUNTS_WORKER_ID = accountsWorkerId;
  }
  // The process transport puts the leased token into the child: the gateway keys of this environment would send it through the gateway (or to
  // another address), so the child takes none of them.
  const childEnvOf = poolTransport === 'process' ? withoutGatewayEnv(childEnvFor(token)) : childEnvFor(token);
  // OMC_WORKER_ALERT_ENV is set by the start process of the worker (the lead's chat switches, settings.json and the panel environment). It reaches
  // this wrapper only: a pool child gets none, and the wrapper sends the alert for it.
  const childEnv = poolWorker ? withoutVariables(childEnvOf, ['OMC_WORKER_ALERT_ENV']) : childEnvOf;
  // What the wrapper did not carry from the project files, and how many instruction sections it
  // read: in the start row of a provider role, next to the per-file stderr lines above.
  const notCarried = projectRestrictions ? projectRestrictions.skipped.reduce((n, s) => n + s.rules + s.hooks, 0) : 0;
  record({
    ...baseRow,
    started_with: { model: onProvider ? (taskModel && taskModel.value) || profile.worker.model : null, effort: onProvider ? profile.worker.effort : null, ...(onProvider && taskModel ? { model_source: taskModel.source } : {}) },
    ...(onProvider ? { project_settings_not_carried: notCarried, project_instructions: instructionRead ? instructionRead.entries.length : 0 } : {}),
    ...(!onProvider && childEnvOf !== env ? { provider_env_stripped: true } : {}),
  });

  // Session slots of provider workers: taken before `claude` starts (a start over the limit waits up to slotWaitMs or refuses), released after `claude` ends,
  // also on a start error. A bad limit value is a configuration error (exit 2), no slot is exit 3.
  let slot = null;
  let leased = false;
  if (onProvider) {
    if (badEnv.has('OMC_PROVIDER_MAX_SESSIONS') || badEnv.has('OMC_PROVIDER_SLOT_WAIT_MS')) {
      record({ ...baseRow, result: RESULT.ABORTED_BAD_CONFIG, reason: 'the session limit or the slot wait has a value that is not valid' });
      fail(2, 'the session limit or the slot wait has a value that is not valid; worker start aborted');
    }
    try { slot = acquireSlot(profile, env); } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      record({ ...baseRow, result: RESULT.ABORTED_BAD_CONFIG, reason: e.message });
      fail(2, `${e.message}; worker start aborted`);
    }
    if (!slot.ok) { record({ ...baseRow, result: RESULT.ABORTED_NO_SLOT }); fail(3, slot.reason); }
    if (slot.waitedMs >= 1000) record({ ...baseRow, slot_wait_ms: slot.waitedMs }); // a real wait (under 1 s is clock noise), a row for measurement
    // The managed local model service of the profile must answer before claude starts (as in provider-launch): the lease is given back
    // in the finally below, or before an interrupted start.
    if (profile.localService) {
      const service = await localService.acquire(profile, env);
      if (!service.ok) {
        releaseSlot(slot.file);
        localService.release(profile, env);
        record({ ...baseRow, result: RESULT.ABORTED_LOCAL_SERVICE, reason: service.reason });
        fail(6, `${service.reason}; worker start aborted${service.tail ? `\n${service.tail}` : ''}`);
      }
      leased = true;
    }
  }
  // Digest of the shared part of .git is taken AFTER the slot: the observation window covers the work of the worker, not the wait for a slot
  // (up to the slot wait limit), so compatible .git changes by other sessions during the wait do not end the task as an integrity failure.
  const digestBefore = gitDigest(gitCwd);
  // The baseline goes to disk for `provider-task result`: the worker posts its result before claude exits, so the reader cannot wait for the check below.
  const baseline = digestBefore && onProvider ? baselineFile(stateDir, team, name) : null;
  if (baseline) { sweepBaselines(stateDir); writeBaseline(baseline, gitCwd, digestBefore); }
  // A signal during an `await` before the spawn (the quota gate above) is not lost: checked here (before the spawn, after taking the slot), the slot is released and the exit code is 128 + signal.
  if (interrupted) {
    if (slot) releaseSlot(slot.file);
    releaseAccount();
    if (leased) localService.release(profile, env);
    removeSettingsCopy();
    fail(signalCode(interrupted), `interrupted by ${interrupted} before claude started`);
  }
  // The child claude is run with spawn and awaited (result in the shape of spawnSync: { status, signal, error }); signals of the wrapper go to it.
  // Failure rows of this start: the hook of the child appends one row per failed API call to accounts/failures.jsonl, with worker_id set to
  // this start's id. Reads continue from the last position; rows of other workers and rows with a session id that is not valid are skipped.
  const failuresFile = accountsStateDir ? join(accountsStateDir, 'failures.jsonl') : null;
  let failureOffset = 0;
  let failureIno = null;
  // The rows of this start already handed out, by line text and count. The writer (appendFailure) rotates by a rename, which gives the file a new inode
  // and may leave it larger than the read position: a replaced file is therefore read again from the top, and the rows already handed out are skipped,
  // so a decided failure is not decided twice.
  const handed = new Map();
  let toSkip = null;
  // A fault of the failure rows (the file cannot be read, a row cannot be decided) is reported on stderr once per text; the start goes on.
  let poolFault = null;
  const reportPoolFault = (e) => {
    const text = mask(`${(e && e.code) || 'error'}: ${(e && e.message) || e}`).slice(0, 300);
    if (text === poolFault) return;
    poolFault = text;
    console.error(`provider-worker: the failure rows of this start cannot be read or decided (${text}); the start goes on`);
  };
  // The rows of the failures file that are not read yet. The file is opened once; its size and inode come from fstat of that descriptor, so a rename
  // between a path stat and the open cannot split them.
  const readFailureRows = () => {
    if (!failuresFile) return [];
    let fd;
    try { fd = openSync(failuresFile, 'r'); } catch (e) { if (e && e.code === 'ENOENT') return []; throw e; }
    try { return readOpenRows(fd); } finally { closeSync(fd); }
  };
  const readOpenRows = (fd) => {
    const stat = fstatSync(fd);
    const size = stat.size;
    if (size < failureOffset || (failureIno !== null && stat.ino !== failureIno)) { // the file was replaced or cut down
      failureOffset = 0;
      toSkip = new Map(handed);
    }
    failureIno = stat.ino;
    if (size <= failureOffset) { // nothing new; an emptied replaced file has been read to its end, so nothing is left to skip
      if (size === failureOffset) toSkip = null;
      return [];
    }
    const data = Buffer.alloc(size - failureOffset);
    readSync(fd, data, 0, data.length, failureOffset);
    const end = data.lastIndexOf(0x0a) + 1; // complete lines only
    if (end === 0) return [];
    failureOffset += end;
    const lines = data.subarray(0, end).toString('utf8').split('\n');
    const rows = [];
    for (const line of lines) {
      let row = null;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || row.worker_id !== accountsWorkerId || !accountsLib.sessionName(row.session_id)) continue;
      const skip = toSkip ? toSkip.get(line) : 0;
      if (skip > 0) { toSkip.set(line, skip - 1); continue; }
      handed.set(line, (handed.get(line) || 0) + 1);
      rows.push(row);
    }
    if (toSkip && failureOffset === size) toSkip = null; // the whole replaced file has been read: nothing left to skip, the rows after it are new
    return rows;
  };
  try { readFailureRows(); } catch (e) { reportPoolFault(e); } // the rows written before this start belong to other starts
  // Resume state of this start: the decision of the run that is going on ({ row, resume }; a decided run reads no more rows), the resumes
  // so far, and the limit rows so far (the bench ladder climbs with them).
  let pendingFailure = null;
  let resumes = 0;
  let limitRows = 0;
  // The turn-failed alert of a run that is not resumed, sent by scripts/turn-failed-notify.mjs on the wrapper environment: the chat settings
  // of the worker's start come with it (OMC_WORKER_ALERT_ENV). The account id is left out, since the hook sends nothing for an account worker. The hook is awaited: the wrapper
  // may end right after this decision. A start that fails sends nothing and ends nothing.
  const notifyNotResumed = (row) => {
    const alertEnv = { ...env };
    delete alertEnv.OMC_ACCOUNTS_WORKER_ID;
    spawnSync(process.execPath, [join(__dirname, '..', 'turn-failed-notify.mjs')], {
      input: JSON.stringify({ hook_event_name: 'StopFailure', session_id: row.session_id, error: row.error, error_details: row.error_details, reset: row.reset, cwd: gitCwd, stream_deferred: true }),
      env: alertEnv,
      stdio: ['pipe', 'ignore', 'ignore'],
      timeout: NOT_RESUMED_ALERT_MS,
      windowsHide: true,
    });
  };
  // Decides on one failure row of the child. A gateway transport only records the exhausted pool: the gateway rotates the accounts itself.
  // A process transport benches the account of the lease. A limit ends the child (SIGTERM, or the exit it already had) and the run is resumed
  // under another account, up to MAX_RESUMES; a rejected login benches the account and is never resumed.
  const decideRow = (row, child) => {
    const { error } = row;
    const limit = error === 'rate_limit' || error === 'billing_error';
    if (poolTransport === 'gateway') {
      if (!limit) return;
      record({ ...baseRow, session_id: row.session_id, result: RESULT.POOL_EXHAUSTED, error });
      console.error(`provider-worker: the account pool is exhausted (${error}); the session is not resumed`);
      pendingFailure = { row, resume: false };
      return;
    }
    if (!limit && error !== 'authentication_failed') return;
    const account = accountLease ? accountLease.account : null;
    if (!account) return;
    pendingFailure = { row, resume: false };
    const bench = (reason, ms) => {
      try { accountsLib.markFailure(profile, env, { session: row.session_id, account, reason, resetAt: Date.now() + ms }); return true; } catch (e) {
        if (!(e instanceof accountsLib.AccountsError)) throw e;
        console.error(`provider-worker: the account ${account} could not be benched (${e.message}); the session is not resumed`);
        return false;
      }
    };
    if (error === 'authentication_failed') {
      bench(ACCOUNT_REASONS.AUTH_REJECTED, AUTH_REJECTED_BENCH_MS);
      console.error(`provider-worker: account ${account} was refused its login (authentication_failed); it is benched and the session is not resumed`);
      return;
    }
    const reason = error === 'rate_limit' ? ACCOUNT_REASONS.RATE_LIMIT : ACCOUNT_REASONS.BILLING;
    const rung = LIMIT_BENCH_MS[Math.min(limitRows, LIMIT_BENCH_MS.length - 1)];
    limitRows += 1;
    if (!bench(reason, rung)) return;
    if (resumes >= MAX_RESUMES) {
      record({ ...baseRow, session_id: row.session_id, result: RESULT.RESUME_LIMIT, error, account });
      console.error(`provider-worker: ${error} on account ${account}; the session was already resumed ${MAX_RESUMES} times and is not resumed again`);
      return;
    }
    // The account of the resumed run is leased before the child is stopped: with no free account the child is left as it is (no SIGTERM) and the
    // session is not resumed, so a pool that is out of accounts does not end the task.
    const next = leaseNext();
    if (!next.ok) {
      record({ ...baseRow, session_id: row.session_id, result: next.result, reason: next.message, error, account });
      console.error(`provider-worker: ${error} on account ${account}; the session is not resumed: ${next.message}`);
      // The child goes on under its account: a later limit row of it is decided again.
      pendingFailure = null;
      return;
    }
    pendingFailure = { row, resume: true, next: next.lease };
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  };
  // Every row that does not resume the run is alerted once. A row after a decision without a resume changes no pool state: only its alert goes out.
  const decide = (row, child) => {
    if (pendingFailure?.resume || interrupted) return;
    if (pendingFailure) {
      notifyNotResumed(row);
      return;
    }
    decideRow(row, child);
    if (!pendingFailure?.resume) notifyNotResumed(row);
  };
  // The arguments of a resumed run: the options of the first run without its session flags, then --resume <session id> and the resume text
  // as the task (the task of the first run is not repeated).
  const resumeArgs = (args, id) => {
    const end = args.indexOf('--');
    const options = end < 0 ? args : args.slice(0, end);
    const kept = [];
    for (let k = 0; k < options.length; k += 1) {
      const a = options[k];
      if (a === '--session-id' || a === '--resume' || a === '-r') { k += 1; continue; }
      if (a.startsWith('--session-id=') || a.startsWith('--resume=') || a === '--continue' || a === '-c') continue;
      kept.push(a);
    }
    return [...kept, '--resume', id, '--', RESUME_TEXT];
  };
  // The child runs with spawn and is awaited (result in the shape of spawnSync: { status, signal, error }); signals of the wrapper go to it.
  // A pool worker reads its failure rows every FAILURE_POLL_MS and once more when the child ends.
  const runChild = (args, childEnvironment) => new Promise((done) => {
    let child;
    try {
      const invocation = settingsLib.starterCommand(binary, args);
      child = spawn(invocation.file, invocation.args, { stdio: 'inherit', env: childEnvironment });
    } catch (e) { done({ error: e }); return; }
    currentChild = child;
    const poll = () => {
      if (!poolWorker) return;
      try {
        for (const row of readFailureRows()) {
          decide(row, child);
          if (pendingFailure?.resume) return;
        }
      } catch (e) { reportPoolFault(e); } // a fault does not end the wrapper: the child is still awaited and its exit ends the run
    };
    const timer = poolWorker ? setInterval(poll, FAILURE_POLL_MS) : null;
    child.on('error', (e) => { clearInterval(timer); done({ error: e }); });
    child.on('exit', (code, signal) => { clearInterval(timer); poll(); done({ status: code, signal }); });
  });
  let result;
  let args = finalArgs;
  try {
    for (;;) {
      result = await runChild(args, { ...childEnv, ...poolEnv });
      // No retry for a provider role: a child ended by a signal (status === null, result.signal) or a signal to the wrapper (`interrupted`) starts no new claude,
      // exit 128 + signal number (below), and the model and effort of a provider role are fixed, so an error must be visible.
      // A Claude pool worker is resumed only after a failure row that asked for it (see decide); its session goes on under another account.
      if (!pendingFailure || !pendingFailure.resume || interrupted) break;
      const { row, next } = pendingFailure;
      pendingFailure = null;
      resumes += 1;
      releaseAccount();
      useLease(next);
      record({ ...baseRow, session_id: row.session_id, result: RESULT.RESUMED_ON, error: row.error, account: next.account, resume: resumes });
      console.error(`provider-worker: ${row.error} on the previous account; the session is resumed on account ${next.account} (resume ${resumes} of ${MAX_RESUMES})`);
      sessionId = row.session_id;
      args = resumeArgs(finalArgs, row.session_id);
    }
  } finally {
    if (slot) releaseSlot(slot.file);
    releaseAccount();
    if (leased) localService.release(profile, env);
    removeSettingsCopy();
    // A lease taken for a resume that did not happen (the wrapper was interrupted) goes back too.
    if (pendingFailure && pendingFailure.next) releaseOwner(pendingFailure.next.owner);
  }
  // After the child ends the signal handlers are removed (default action): classifying a failure (the quota read up to 15 s, the transcript, the .git digest) no longer swallows SIGTERM/SIGINT/SIGHUP.
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.removeAllListeners(signal);
  // Failure class of a provider worker after `claude` ends: a final row with the field `class` (next to the `result` of the start row). Observations: the error field of the session transcript
  // (the last record with isApiErrorMessage true, or with an error field authentication_failed or billing_error; its text carries the prefix "API Error:", provider codes, authentication_failed, billing_error) and a quota read after the failure (`provider-quota --json`; an element of the breaker).
  // The output of the commands of the worker is not read (stdio inherit), so it cannot change the class (the text "429" of a test run by the worker gives no throttle). No transcript or no quota read: classification without them.
  if (onProvider && !result.error && (result.status ?? (result.signal ? 1 : 0)) !== 0) {
    const exitCode = result.status ?? (result.signal ? 1 : 0);
    let text = null;
    try {
      for (const project of readdirSync(join(configDir, 'projects'))) {
        const transcript = join(configDir, 'projects', project, `${sessionId}.jsonl`);
        if (!existsSync(transcript)) continue;
        const lines = readFileSync(transcript, 'utf8').trim().split('\n').slice(-500);
        for (let i = lines.length - 1; i >= 0; i--) {
          let row = null;
          try { row = JSON.parse(lines[i]); } catch { /* a truncated or non-JSON line is no API error record */ }
          // A record with an error code in its error field counts too, as the old line match did (the flag is set on the real records).
          if (row?.isApiErrorMessage === true || ['authentication_failed', 'billing_error'].includes(row?.error)) { text = lines[i]; break; }
        }
        break;
      }
    } catch { /* no transcript: classification without it */ }
    let quota = null;
    try {
      const read = spawnSync(process.execPath, [join(__dirname, 'provider-quota.cjs'), '--json'], { encoding: 'utf8', env, timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] });
      if (read.status === 0 && read.stdout) quota = JSON.parse(read.stdout); // a failed quota read (also a timeout): classification without it
    } catch { /* no quota read: classification without it */ }
    record({ ...baseRow, result: RESULT.END, exit_code: exitCode, class: failureClass({ text, quota }, profile) });
  }
  if (result.error) fail(127, `cannot start claude: ${result.error.code || result.error.message}`);
  // Integrity check of .git after the worker ends: a change of the shared part (config, hooks, info/*) makes the task failed with the class integrity
  // (an event row with the class integrity, which the task journal and the result validator read), with a message for the lead on stderr (pane) and no result handed over (the lead decides).
  // The worker posts its result BEFORE claude exits, so this check can run after a verdict was read: `provider-task result` therefore also compares the baseline written above
  // with the live .git until this check has marked it, and upgrades a saved success when the row appears later. The check only detects: a hook written by the worker may stay on disk, the lead removes it.
  if (digestBefore) {
    const difference = compareDigest(digestBefore, gitDigest(gitCwd));
    if (difference) record({ ...baseRow, result: RESULT.INTEGRITY, class: FAILURE_CLASSES.INTEGRITY, git_change: difference, launcher_exit: result.status ?? (result.signal ? `signal:${result.signal}` : null) });
    if (baseline) markBaselineChecked(baseline); // after the row: from here on the wrapper verdict decides, not a later live comparison
    if (difference) fail(1, `the shared part of .git of the repository (${gitCwd}) changed while the worker ran: ${difference}; task failed (class integrity), the result is not handed over; the check only detects: a hook written by the worker may have stayed on disk, the lead removes it`);
  }
  // Exit code: a signal to the wrapper wins over the child signal and the child code (wrapper interrupted: 128 + that signal, also when the child ignored it and ended normally);
  // otherwise the child code, or 128 + the child signal number.
  process.exit(interrupted ? signalCode(interrupted) : result.signal ? signalCode(result.signal) : result.status ?? 0);
})();
