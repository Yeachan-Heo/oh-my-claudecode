/* global process */
// The PreToolUse rules of the secrets group (OMC_ENABLE_TOOLS=secrets), shared by the package enforcer (scripts/pre-tool-enforcer.mjs)
// and the installed hook (templates/hooks/pre-tool-use.mjs). The rules of secret-substitute.mjs load only while the group is on.

import { isToolGroupEnabled } from './tool-groups.mjs';
import { SANDBOX_TOOL_PATTERN, sandboxRuns } from './sandbox-guard.mjs';

/** Whether the call comes from Codex: a plugin root or a turn id. */
export function isCodexPreToolUse(input) {
  return Boolean(process.env.PLUGIN_ROOT) ||
    Boolean(input && typeof input === 'object' && typeof input.turn_id === 'string');
}

// Opt-in secrets group (OMC_ENABLE_TOOLS=secrets): the rules of secret-substitute.mjs, loaded while the group is on, else null.
export async function loadSecretCommandRules() {
  if (!process.env.OMC_ENABLE_TOOLS) return null;
  if (!isToolGroupEnabled('secrets', process.env.OMC_ENABLE_TOOLS, process.env.OMC_DISABLE_TOOLS)) return null;
  return import('./secret-substitute.mjs');
}

export function secretDenyOutput(reason) {
  return {
    continue: true,
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  };
}

// The secret markers of a Bash command (secret-substitute.mjs), the last transform before the output. A command the model wrote
// with `omc secret get` or `omc secret proxy` is refused, and so is a marker on Codex, which answers allow for any call that carries updatedInput. A refused
// marker replaces the output with a deny. A rewrite asks the person before the command runs: the decision names the command as the
// model wrote it, so the person sees what the proxy or the nonce read will run. A store that cannot be read is a deny, never a crash.
// The shell tools the secrets group reads: the model's wrapper and nonce commands are refused in all of them, a marker is replaced in Bash only.
// `rules` is the result of loadSecretCommandRules(), null while the group is off.
const SECRET_SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor']);
export function withSecretCommand(output, input, rules) {
  if (!rules || !input || typeof input !== 'object') return output;
  const toolName = input.tool_name ?? input.toolName;
  if (!SECRET_SHELL_TOOLS.has(toolName)) return output;
  const toolInput = input.tool_input ?? input.toolInput ?? {};
  const original = typeof toolInput.command === 'string' ? toolInput.command : '';
  if (!original) return output;
  const modelRead = rules.denyModelSecretGet(original);
  if (modelRead) return secretDenyOutput(modelRead);
  if (toolName !== 'Bash') {
    return rules.hasSecretMarker(original)
      ? secretDenyOutput('[SECRETS] a secret marker is replaced in Bash commands only: write the command as a Bash call')
      : output;
  }
  if (isCodexPreToolUse(input) && rules.hasSecretMarker(original)) {
    return secretDenyOutput('[SECRETS] secret markers run in Claude Code only: Codex would allow the whole rewritten command without asking. Write the command without the marker.');
  }
  const hookOutput = output?.hookSpecificOutput && typeof output.hookSpecificOutput === 'object' ? output.hookSpecificOutput : null;
  if (hookOutput?.permissionDecision === 'deny') return output;
  const sourceInput = hookOutput?.updatedInput && typeof hookOutput.updatedInput === 'object' ? hookOutput.updatedInput : toolInput;
  const written = typeof sourceInput.command === 'string' ? sourceInput.command : original;
  let rewritten;
  try {
    rewritten = rules.rewriteSecretCommand(written);
  } catch (error) {
    return secretDenyOutput(`[SECRETS] the secret store cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (rewritten === null) return output;
  if (rewritten.deny) return secretDenyOutput(rewritten.deny);
  const reason = `[SECRETS] this command uses stored secret values. Approve it only if it is what you expect. Command as written: ${written}`;
  return {
    ...output,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      ...(hookOutput ?? {}),
      permissionDecision: 'ask',
      permissionDecisionReason: hookOutput?.permissionDecisionReason ? `${hookOutput.permissionDecisionReason}\n${reason}` : reason,
      updatedInput: { ...sourceInput, command: rewritten.command },
    },
  };
}

// Opt-in secrets group (OMC_ENABLE_TOOLS=secrets): a sandbox run (sandbox_run, sandbox_batch) is read as a shell command, for the store and
// for the model's get and proxy commands. A marker is replaced in Bash only, so a run that holds one is refused. `rules` is the result of
// loadSecretCommandRules(), null while the group is off.
export function secretSandboxDeny(rules, toolName, toolInput, cwd) {
  if (!rules || !SANDBOX_TOOL_PATTERN.test(toolName)) return null;
  for (const run of sandboxRuns(toolName, toolInput)) {
    // A bash program is judged as it is; a python or node program is judged with its interpreter name, as Bash judges `node -e`.
    const command = run.language === 'bash' ? run.code : `${run.language} ${run.code}`;
    const reason = rules.secretStoreDenial('Bash', { command }, { cwd })
      ?? rules.denyModelSecretGet(command)
      ?? (rules.hasSecretMarker(command) ? '[SECRETS] a secret marker is replaced in Bash commands only: write the command as a Bash call' : null);
    if (reason) return reason;
  }
  return null;
}

// Opt-in secrets group (OMC_ENABLE_TOOLS=secrets): secret_request is for the main session only. A subagent that asks for a secret
// is refused here: the secret is then a matter for the person, not for the agent chain. The tool name carries the server name of the
// standalone server (`mcp__t__`) or the plugin (`mcp__plugin_oh-my-claudecode_t__`), and a call from a subagent carries agent_id.
const SECRET_REQUEST_TOOL = /^mcp__.*__secret_request$/;
export async function evaluateSecretSubagentCall(toolName, data) {
  if (!SECRET_REQUEST_TOOL.test(toolName)) return null;
  const agentId = typeof data?.agent_id === 'string' ? data.agent_id : typeof data?.agentId === 'string' ? data.agentId : '';
  if (!agentId) return null;
  if (!isToolGroupEnabled('secrets', process.env.OMC_ENABLE_TOOLS, process.env.OMC_DISABLE_TOOLS)) return null;
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: '[SECRETS] secret_request is for the main session only: a subagent cannot ask for a secret. Ask the main session to request it.',
    },
  };
}
