/**
 * effect_commit: sends one protected external effect to the provider command, which checks its current policy and
 * performs or refuses it. The tool needs OMC_EFFECT_ACCEPT=1 and the opt-in group effect (OMC_ENABLE_TOOLS=effect).
 */

import { join } from 'path';
import { z } from 'zod';
import type { ToolDef } from '../mcp/tool-registry.js';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { resolveSessionId } from '../lib/session-id.js';
import { effectCommit, type EffectCommitInput } from '../features/effect-journal/commit.js';
import { EFFECT_ACCEPT_RULES_FILE, loadEffectAcceptRules } from '../../scripts/lib/effect-accept.mjs';

export interface EffectToolContext {
  projectRoot: string;
  env: NodeJS.ProcessEnv;
  sessionId: string | undefined;
}

interface EffectToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const effectCommitShape = {
  effect_kind: z.string().describe('Kind of the protected effect, for example "release"'),
  effect_id: z.string().describe('Unique id of this effect; a retry with the same id and arguments returns the stored decision'),
  args: z.record(z.unknown()).describe('Arguments of the effect; they are bound to the id and sent to the provider'),
};

/** The switch and the provider command, read from the environment the tool was started with. */
function effectSettings(env: NodeJS.ProcessEnv): { accept: boolean; providerCommand: string | undefined } {
  return { accept: env.OMC_EFFECT_ACCEPT === '1', providerCommand: env.OMC_EFFECT_PROVIDER_CMD || undefined };
}

function failure(error: string, message: string): EffectToolResult {
  return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error, message }) }], isError: true };
}

export async function runEffectCommitTool(args: unknown, context: EffectToolContext): Promise<EffectToolResult> {
  const settings = effectSettings(context.env);
  if (!settings.accept) {
    return failure('effect_accept_disabled', 'set OMC_EFFECT_ACCEPT=1 to send protected effects through effect_commit');
  }
  const root = getOmcRoot(context.projectRoot, context.env);
  const loaded = loadEffectAcceptRules(join(root, EFFECT_ACCEPT_RULES_FILE));
  if (loaded.error) return failure('rules_invalid', `the effect rules file is invalid: ${loaded.error}`);

  const outcome = await effectCommit(args as EffectCommitInput, {
    stateDir: join(root, 'state'),
    providerCommand: settings.providerCommand,
    sessionId: context.sessionId,
    rules: loaded.rules,
  });
  return {
    content: [{ type: 'text', text: JSON.stringify(outcome) }],
    ...(outcome.ok ? {} : { isError: true }),
  };
}

export const effectTools: ToolDef[] = [
  {
    name: 'effect_commit',
    description:
      'Send one protected external effect to the provider command, which checks its current policy and performs or refuses it. ' +
      'Returns the decision and receipt. A repeated effect_id with the same arguments replays the stored decision; with other ' +
      'arguments it is refused. An unconfirmed effect is outcome_unknown and is never sent again. Needs OMC_EFFECT_ACCEPT=1.',
    annotations: { destructiveHint: true, openWorldHint: true },
    schema: effectCommitShape,
    handler: (args) =>
      runEffectCommitTool(args, {
        projectRoot: process.cwd(),
        env: process.env,
        sessionId: resolveSessionId({ context: 'cli' }),
      }),
  },
];
