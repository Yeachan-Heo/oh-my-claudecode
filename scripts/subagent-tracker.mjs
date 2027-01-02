#!/usr/bin/env node
/* global process, console, setTimeout, clearTimeout */
import { createRequire } from 'module';
import { join } from 'path';
import { existsSync, readdirSync } from 'fs';
const require = createRequire(import.meta.url);
import { readStdin } from './lib/stdin.mjs';
import { getGlobalOmcStatePath } from './lib/global-state-root.mjs';
const { roleOf, writeAgentRole } = require('./provider/lib/agent-role.cjs');

function shouldSkipSubagentTracker(action) {
  if (process.env.DISABLE_OMC === '1' || process.env.DISABLE_OMC === 'true') {
    return true;
  }

  const skipHooks = (process.env.OMC_SKIP_HOOKS || '')
    .split(',')
    .map((hook) => hook.trim())
    .filter(Boolean);
  const hookName = action === 'start' ? 'subagent-start' : action === 'stop' ? 'subagent-stop' : 'subagent-tracker';

  return skipHooks.includes(hookName) || skipHooks.includes('subagent-tracker');
}

// Opt-in agent pool (OMC_JEV_POOL=1, or a spend ceiling, whose reservations the stop releases): the pool module and the spend
// policy are imported only when one of them is set, so with both unset this hook does no extra work. The pool is independent of
// the tracker skip switches and fails open.
async function agentPoolEnabled() {
  if (String(process.env.OMC_JEV_POOL ?? '').trim() === '1') return true;
  // spendPolicy is null unless a ceiling variable is non-empty, so without one the module is not loaded.
  if (!String(process.env.OMC_SPEND_CEILING_TOKENS ?? '').trim() && !String(process.env.OMC_SPEND_CEILING_USD ?? '').trim()) return false;
  const { spendPolicy } = await import('./lib/spend-admission.mjs');
  return spendPolicy(process.env) !== null;
}

// Time cap of the agent pool step (ms). SubagentStart and PostToolUseFailure have the shortest
// manifest timeout of the hooks that run this step, 3 s. run.cjs stops such a hook 0.5 s before
// that timeout on every platform (inner budget 2.5 s). The rest of the hook runs after this step,
// and a SubagentStart also reads its memory then (up to 1 s), so with the pool and the memory both
// on, the hook can pass its budget.
const AGENT_POOL_STEP_LIMIT_MS = 1000;
let agentPoolStepTimedOut = false;

// The role of a subagent is written only when its provider session has the account pool on and some account lists roles: settings.cjs
// sets OMC_PROVIDER_AGENT_ROLES=1 for exactly that case. The account pool reads the file from the state directory of the session
// (OMC_PROVIDER_STATE_DIR). Every other session writes nothing. A failure is not an error of the hook: the subagent then takes the
// account of its session.
const agentRolesEnabled = () => process.env.OMC_PROVIDER_AGENT_ROLES === '1';

function recordAgentRole(data) {
  const stateDir = process.env.OMC_PROVIDER_STATE_DIR;
  if (!stateDir || !agentRolesEnabled()) return;
  try {
    writeAgentRole(join(stateDir, 'accounts'), data?.session_id, data?.agent_id, roleOf(data?.agent_type));
  } catch { /* fail-open */ }
}

async function runAgentPool(data) {
  if (!(await agentPoolEnabled())) return;
  let timer;
  try {
    const step = import('./lib/jev-pool.mjs').then(({ handlePoolHookEvent }) => handlePoolHookEvent(data));
    const limit = new Promise((resolve) => {
      timer = setTimeout(() => {
        agentPoolStepTimedOut = true;
        resolve();
      }, AGENT_POOL_STEP_LIMIT_MS);
    });
    await Promise.race([step, limit]);
  } catch { /* fail-open */ } finally {
    clearTimeout(timer);
  }
}

// A step past its cap can leave its handler holding timers or sockets, which would keep the process
// alive until run.cjs kills it and drops its output. Once stdout is flushed, exit with the exit code.
function exitAfterAgentPoolTimeout() {
  if (!agentPoolStepTimedOut) return;
  process.stdout.write('', () => process.exit(process.exitCode ?? 0));
}

// The result file of a stop, with the state root it lives under, when OMC_AGENT_RESULT=1 and the agent id and session are safe for a file name.
// The store is imported only with the switch on, so the hook does no extra work without it.
async function agentResultTarget(data) {
  if (process.env.OMC_AGENT_RESULT !== '1') return undefined;
  try {
    const { agentResultFile } = await import('./lib/agent-result-store.mjs');
    const { resolveOmcStateRoot } = await import('./lib/state-root.mjs');
    const omcRoot = await resolveOmcStateRoot(typeof data.cwd === 'string' && data.cwd ? data.cwd : process.cwd());
    const file = agentResultFile(omcRoot, data);
    return file ? { omcRoot, file } : undefined;
  } catch {
    return undefined;
  }
}

// The state root and the session of a hook call, when OMC_AGENT_YIELD=1. The structured-result modules are imported only with the switch on.
async function yieldContext(data) {
  if (process.env.OMC_AGENT_YIELD !== '1') return undefined;
  const { hookSessionId } = await import('./lib/agent-result-store.mjs');
  const { resolveOmcStateRoot } = await import('./lib/state-root.mjs');
  const omcRoot = await resolveOmcStateRoot(typeof data.cwd === 'string' && data.cwd ? data.cwd : process.cwd());
  return { omcRoot, sessionId: hookSessionId(data) };
}

// Gives the declaration that the Agent call left pending to the subagent that starts: its record names the declared schema, steps and
// workpool. A failure leaves the subagent undeclared (fail-open).
async function adoptAgentDeclaration(data) {
  try {
    const context = await yieldContext(data);
    if (!context) return;
    const { adoptPendingDeclaration } = await import('./lib/agent-yield.mjs');
    adoptPendingDeclaration(context.omcRoot, context.sessionId, data.agent_id, data.agent_type);
  } catch { /* fail-open: the subagent runs without a declaration */ }
}

// The next step of a declared subagent that ended its turn, moved on in its record; undefined when it has no step left (fail-open).
async function nextAgentStep(data) {
  try {
    const context = await yieldContext(data);
    if (!context) return undefined;
    const { advanceAgentStep } = await import('./lib/agent-yield.mjs');
    return advanceAgentStep(context.omcRoot, context.sessionId, data.agent_id);
  } catch {
    return undefined;
  }
}

// Whether the subagent declared a structured result that it has not submitted (fail-open: not pending).
async function agentYieldPending(data) {
  try {
    const context = await yieldContext(data);
    if (!context) return false;
    const { yieldPendingOf } = await import('./lib/agent-yield.mjs');
    return yieldPendingOf(context.omcRoot, context.sessionId, data.agent_id);
  } catch {
    return false;
  }
}

// The value the agent yielded through agent_yield (OMC_AGENT_YIELD=1), or undefined when it yielded none. Imported only with the switch on.
async function agentYieldStructured(omcRoot, data) {
  if (process.env.OMC_AGENT_YIELD !== '1') return undefined;
  const { hookSessionId } = await import('./lib/agent-result-store.mjs');
  const { readYieldRecord, structuredOf, yieldRecordFile } = await import('./lib/agent-yield.mjs');
  const file = yieldRecordFile(omcRoot, hookSessionId(data), data.agent_id);
  return file ? structuredOf(readYieldRecord(file)) : undefined;
}

// The background jobs the subagent started, as the PreToolUse hook recorded them (OMC_BG_JOBS_GATE=1); the host confirms them at the stop.
// The owned-jobs module is imported only with the switch on, and a failure yields no jobs (fail-open).
async function ownedTasksOf(data) {
  if (process.env.OMC_BG_JOBS_GATE !== '1') return [];
  try {
    const { hookSessionId } = await import('./lib/agent-result-store.mjs');
    const { resolveOmcStateRoot } = await import('./lib/state-root.mjs');
    const { readOwnedJobs } = await import('./lib/owned-jobs.mjs');
    const omcRoot = await resolveOmcStateRoot(typeof data.cwd === 'string' && data.cwd ? data.cwd : process.cwd());
    return readOwnedJobs(omcRoot, hookSessionId(data), data.agent_id);
  } catch {
    return [];
  }
}

// Writes the result file of a stop. The text is the report the completion gate judged (resolveSubagentReport, the same source).
async function saveAgentResult(omcRoot, data, result) {
  try {
    const { storeAgentResult } = await import('./lib/agent-result-store.mjs');
    const { resolveSubagentReport } = await import('../dist/hooks/subagent-tracker/index.js');
    const structured = await agentYieldStructured(omcRoot, data);
    storeAgentResult(omcRoot, data, result, { resolveReport: resolveSubagentReport, structured });
  } catch { /* fail-open: the stop was answered already */ }
}

// Opt-in background limit (permissions.maxBackgroundTasks, OMC_MAX_BACKGROUND_TASKS): a stopped agent drops its own
// running record, by its agent_id. A SubagentStop that carries background_tasks also settles the records against the host's list. Called only for a
// stop that is not blocked. The library is imported and the limit read only when the session's state file exists: the file is written only once
// the limit has taken a slot, so without it nothing is settled. Fail-open.
async function settleBackgroundRecords(data) {
  try {
    const cwd = typeof data.cwd === 'string' && data.cwd ? data.cwd : process.cwd();
    const sessionId = typeof data.session_id === 'string' ? data.session_id : typeof data.sessionId === 'string' ? data.sessionId : '';
    const { resolveOmcStateRoot } = await import('./lib/state-root.mjs');
    const omcRoot = await resolveOmcStateRoot(cwd);
    // The file the library keeps (sessionDirPath(omcRoot, sessionId, BACKGROUND_TASKS_FILE)), named here without importing the library.
    const { sessionDirPath } = await import('./lib/agent-result-store.mjs');
    const stateFile = sessionDirPath(omcRoot, sessionId, 'background-tasks.json');
    if (stateFile === undefined || !existsSync(stateFile)) return;
    const lib = await import('./lib/background-limit.mjs');
    if (lib.backgroundTaskLimit(cwd, process.env) === null) return;
    lib.releaseAgentRecord({ omcRoot, sessionId, agentId: data.agent_id });
    if (Array.isArray(data.background_tasks)) lib.reconcileWithHost(omcRoot, sessionId, data.background_tasks);
  } catch { /* fail-open */ }
}

// Whether the check-queue directory holds a tool ticket file. Read before the queue module is loaded.
function hasToolTicketFile() {
  try {
    return readdirSync(getGlobalOmcStatePath('check-queue')).some((name) => name.startsWith('tool-'));
  } catch {
    return false;
  }
}

// The tool tickets of a stopped subagent (scripts/lib/check-queue.mjs) end with it. The queue module loads only when a tool ticket file exists.
// Called only for a stop that is not blocked. Fail-open.
async function releaseSubagentToolTickets(data) {
  if (typeof data.session_id !== 'string' || typeof data.agent_id !== 'string' || data.agent_id === '') return;
  if (!hasToolTicketFile()) return;
  try {
    const lib = await import('./lib/check-queue.mjs');
    lib.releaseAgentToolTickets({ sessionId: data.session_id, agentId: data.agent_id });
  } catch { /* fail-open */ }
}

async function main() {
  const action = process.argv[2]; // 'start' or 'stop'

  if (shouldSkipSubagentTracker(action)) {
    if ((await agentPoolEnabled()) || (action === 'start' && agentRolesEnabled())) {
      try {
        const data = JSON.parse(await readStdin());
        if (action === 'start') recordAgentRole(data);
        await runAgentPool(data);
      } catch { /* fail-open */ }
    }
    console.log(JSON.stringify({ continue: true, suppressOutput: true }));
    return;
  }

  // Read stdin (timeout-protected, see issue #240/#459)
  const input = await readStdin();

  // Set by the opt-in verdict gate (OMC_VERDICT_GATE=1) on a stop whose final report has no VERDICT field.
  let verdictBlock = null;
  try {
    const data = JSON.parse(input);
    if (action === 'start') recordAgentRole(data);
    // A stop releases its pool reservation only after the tracker has decided: a blocked stop keeps the agent working.
    if (action !== 'stop') await runAgentPool(data);
    // The session premise audit judges the critic's last message in this process, so it needs no hook entry of its own. Only a
    // critic stop loads its module (verdictHook does nothing for any other agent), and a failure there never skips the rest of the stop.
    let auditValid = false;
    if (action === 'stop' && /(^|:)critic$/.test(String(data.agent_type ?? ''))) {
      try {
        const { verdictHook } = await import('./session-audit-verdict.mjs');
        auditValid = (await verdictHook(data)) === true;
      } catch { /* fail-open: the audit is advisory */ }
    }
    // The verdict gate module is imported only when its switch is on; it fails open with the rest of this hook. A
    // token-validated audit answer uses the audit vocabulary (OKAY, ITERATE, REJECT, INSUFFICIENT_EVIDENCE) instead.
    if (action === 'stop' && String(process.env.OMC_VERDICT_GATE ?? '').trim() === '1') {
      const { decideVerdictGate } = await import('./lib/verdict-gate.mjs');
      verdictBlock = decideVerdictGate(data, process.env, { auditValid });
    }
    const { handleSubagentStart, handleSubagentStop } = await import('../dist/hooks/subagent-tracker/index.js');

    let result;
    if (action === 'start') {
      await adoptAgentDeclaration(data);
      result = await handleSubagentStart(data);
    } else if (action === 'stop') {
      // A declared step that is due goes to the subagent, which keeps working: the stop is not answered here and its reservation stays.
      const step = await nextAgentStep(data);
      if (step !== undefined) {
        console.log(JSON.stringify({ continue: true, hookSpecificOutput: { hookEventName: 'SubagentStop', additionalContext: step } }));
        return;
      }
      const yieldPending = await agentYieldPending(data);
      try {
        // Content rules (OMC_CONTENT_RULES=1) decide first, the way the verdict gate does: a blocked stop is not recorded as completed
        // by the tracker, and the completion gate does not count it. The module is loaded only with the switch on. A stop that the
        // verdict gate blocks skips them: its block overwrites this output, so a content block decided here would be used up unseen.
        let contentBlock = null;
        if (process.env.OMC_CONTENT_RULES === '1' && verdictBlock?.decision !== 'block') {
          const { stopContentBlock } = await import('./lib/content-rules.mjs');
          contentBlock = await stopContentBlock(data);
        }
        result = contentBlock ?? await handleSubagentStop(data, { yieldPending, ownedTasks: await ownedTasksOf(data) });
      } finally {
        // A blocked stop keeps the agent working, so its reservation stays; a failed stop still releases it.
        if (result?.decision !== 'block' && verdictBlock?.decision !== 'block') {
          await runAgentPool(data);
          await settleBackgroundRecords(data);
          await releaseSubagentToolTickets(data);
        }
      }
    } else {
      console.error(`[subagent-tracker] Unknown action: ${action}`);
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
      return;
    }

    if (verdictBlock) result = { ...result, ...verdictBlock };
    // A stop that is not blocked ends the agent: its open questions answer to its parent from now on (OMC_WISHLIST=1, lib/wishlist.mjs).
    if (action === 'stop' && result?.decision !== 'block' && data.agent_id && process.env.OMC_WISHLIST === '1') {
      try {
        const { markAskAgentEnded } = await import('./lib/wishlist.mjs');
        const { resolveOmcStateRoot, sharedProjectDir } = await import('./lib/state-root.mjs');
        markAskAgentEnded(await resolveOmcStateRoot(sharedProjectDir(data.cwd || process.cwd())), data.agent_id);
      } catch {
        // Best-effort: without the marker the answer waits for the agent's own next hook.
      }
    }
    // OMC_AGENT_RESULT=1: the full report is written after the answer is printed, so a slow write cannot hold the answer back. The path goes in
    // the systemMessage, which is why it is worked out here, before the print.
    const resultTarget = action === 'stop' && result?.decision !== 'block' ? await agentResultTarget(data) : undefined;
    if (resultTarget) result = { ...result, systemMessage: `OMC saved the full result of agent ${data.agent_id}: ${resultTarget.file}` };
    console.log(JSON.stringify(result));
    if (resultTarget) await saveAgentResult(resultTarget.omcRoot, data, result);
    // A stop that is not blocked is the agent's last: its <remember> tags go to the session's working notes, each saved once. This runs after
    // the answer and the full report, so a busy notepad cannot hold either back.
    if (action === 'stop' && result?.decision !== 'block') {
      try {
        const { rememberSubagentReport } = await import('./lib/remember-tags.mjs');
        await rememberSubagentReport(data);
      } catch {
        // The answer is printed already: a failed load or save must not print a second answer from the catch below.
      }
    }
  } catch (error) {
    console.error('[subagent-tracker] Error:', error.message);
    console.log(JSON.stringify(verdictBlock ?? { continue: true, suppressOutput: true }));
  }
}

main().then(exitAfterAgentPoolTimeout);
