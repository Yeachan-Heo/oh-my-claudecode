/**
 * `omc attention` - the sessions and OMC items that wait for you (opt-in: OMC_ATTENTION=1).
 */
import {
  collectAttention,
  type AttentionItem,
  type AttentionResult,
} from '../../features/attention/index.js';
import { loadAllMappings } from '../../notifications/session-registry.js';

export interface AttentionArgs {
  json?: boolean;
  all?: boolean;
}

export interface AttentionOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface AttentionCommandResult {
  code: number;
  stdout: string;
}

const OFF_NOTICE = 'omc attention is off: set OMC_ATTENTION=1 to list the sessions that wait for you';

/** The sessions whose notification panel is known, from the same registry the messenger replies use. */
function panelSessions(): Set<string> {
  return new Set(loadAllMappings().filter((mapping) => !!mapping.tmuxPaneId).map((mapping) => mapping.sessionId));
}

/** One group per location, in the order the items arrive. A host that did not answer is named first. */
export function renderAttentionText(result: AttentionResult): string {
  const lines: string[] = [];
  if (result.host !== 'ok') lines.push(`host: ${result.host}`);
  if (result.items.length === 0) return [...lines, '(nothing waits for you)'].join('\n');

  const groups = new Map<string, AttentionItem[]>();
  for (const item of result.items) {
    const key = item.location ?? '(no location)';
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  for (const [location, items] of groups) {
    lines.push(location);
    for (const item of items) {
      lines.push(`  ${item.severity} ${item.kind} ${item.session_id ?? '-'} -> ${item.recommended_action}`);
      if (item.operator_question !== null) lines.push(`      ? ${item.operator_question}`);
    }
  }
  return lines.join('\n');
}

export async function attentionCommand(
  args: AttentionArgs,
  options: AttentionOptions = {},
): Promise<AttentionCommandResult> {
  const env = options.env ?? process.env;
  if (env.OMC_ATTENTION !== '1') return { code: 0, stdout: OFF_NOTICE };

  const panels = panelSessions();
  const result = await collectAttention({
    cwd: options.cwd ?? process.cwd(),
    all: args.all === true,
    env,
    hasPanel: (sessionId) => panels.has(sessionId),
  });
  return { code: 0, stdout: args.json ? JSON.stringify(result, null, 2) : renderAttentionText(result) };
}
