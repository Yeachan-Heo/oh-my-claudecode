/**
 * `omc attention` - the sessions and OMC items that wait for you. The list needs no switch; replies into a session and the
 * HUD cache stay behind OMC_ATTENTION=1.
 */
import {
  collectAttention,
  HOST_READ_TIMEOUT_MS,
  sessionHostState,
  writeAttentionCache,
  type AttentionHostStatus,
  type AttentionItem,
  type AttentionResult,
} from '../../features/attention/index.js';
import { plainAskText } from '../../../scripts/lib/wishlist.mjs';
import { loadAllMappings } from '../../notifications/session-registry.js';

export interface AttentionArgs {
  json?: boolean;
  all?: boolean;
  /** Write the HUD cache and print nothing (the HUD runs this in the background). */
  refreshCache?: boolean;
}

export interface AttentionOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface AttentionCommandResult {
  code: number;
  stdout: string;
}

const OFF_NOTICE = 'omc attention is off: set OMC_ATTENTION=1 to reply from here';

/** One sentence for a host that gave no session list: the other sources are still listed. */
const HOST_NOTICE: Record<Exclude<AttentionHostStatus, 'ok'>, string> = {
  unavailable:
    'claude agents gave no session list (missing, failed, or in an unknown format): sessions are not listed, OMC items are.',
  timeout: `claude agents did not answer within ${HOST_READ_TIMEOUT_MS / 1000} s: sessions are not listed, OMC items are.`,
};

/** The sessions whose notification panel is known, from the same registry the messenger replies use. */
function panelSessions(): Set<string> {
  return new Set(loadAllMappings().filter((mapping) => !!mapping.tmuxPaneId).map((mapping) => mapping.sessionId));
}

/**
 * One group per location, in the order the items arrive. A host that did not answer is named first. The open wishes
 * follow in their own section, after the queue.
 */
export function renderAttentionText(result: AttentionResult): string {
  const lines: string[] = [];
  if (result.host !== 'ok') lines.push(HOST_NOTICE[result.host]);
  if (result.items.length === 0) {
    lines.push('(nothing waits for you)');
  } else {
    const groups = new Map<string, AttentionItem[]>();
    for (const item of result.items) {
      const key = item.location ?? '(no location)';
      groups.set(key, [...(groups.get(key) ?? []), item]);
    }
    for (const [location, items] of groups) {
      lines.push(location);
      for (const item of items) {
        lines.push(`  ${item.severity} ${item.kind} ${item.session_id ?? '-'} -> ${item.recommended_action}`);
        if (item.summary !== '') lines.push(`      ${item.summary}`);
        if (item.operator_question !== null) lines.push(`      ? ${item.operator_question}`);
      }
    }
  }
  if (result.wishes.length > 0) {
    lines.push(`wishes (${result.wishes.length} open)`);
    for (const wish of result.wishes) lines.push(`  ${wish.kind} ${wish.wish_key}: ${wish.text}`);
  }
  if (result.asks.length > 0) {
    lines.push(`questions for you (${result.asks.length} open, answer with \`omc answer <ask_id> <text>\`)`);
    for (const ask of result.asks) lines.push(`  ${ask.ask_id}: ${plainAskText(ask.question)}`);
  }
  return lines.join('\n');
}

/**
 * Sends `text` into the panel of a session, through the injection the messenger replies use (same sanitising, same
 * pane paths). A session with no known panel is not sent to; the answer then goes to its terminal.
 */
export async function attentionReply(
  sessionId: string,
  text: string,
  options: AttentionOptions = {},
): Promise<AttentionCommandResult> {
  const env = options.env ?? process.env;
  if (env.OMC_ATTENTION !== '1') return { code: 1, stdout: OFF_NOTICE };
  if (text.trim() === '') return { code: 1, stdout: 'The reply is empty; nothing was sent.' };

  // The newest mapping: the registry appends, and one session has several (session-start, session-idle, questions).
  const mapping = loadAllMappings().findLast((entry) => entry.sessionId === sessionId && !!entry.tmuxPaneId);
  if (!mapping) {
    const { attachId } = await sessionHostState(sessionId, env);
    const where = attachId !== null ? `claude attach ${attachId}` : 'its terminal';
    return { code: 1, stdout: `No panel is known for session ${sessionId}. Answer in its terminal: ${where}` };
  }

  const { buildDaemonConfig, handleApprovalReply, injectReply, parseApprovalReply } = await import(
    '../../notifications/reply-listener.js'
  );
  if (mapping.approvalRef) {
    // An approval gate is resolved by its decision, never by text typed into the pane.
    if (parseApprovalReply(text) === null) {
      return { code: 1, stdout: `Nothing was recorded: the reply is not a decision for session ${sessionId}.` };
    }
    const decision = handleApprovalReply(mapping.approvalRef, text, 'attention');
    return decision !== null
      ? { code: 0, stdout: `Recorded ${decision} for session ${sessionId}.` }
      : {
          code: 1,
          stdout: `Nothing was recorded: the decision for session ${sessionId} could not be written (unknown run, or already decided).`,
        };
  }

  const { refusal } = await sessionHostState(sessionId, env);
  if (refusal !== null) return { code: 1, stdout: `Nothing was sent: ${refusal}. Answer in its terminal.` };

  const config = await buildDaemonConfig();
  if (!config) {
    return { code: 1, stdout: 'Replies are not configured: enable a reply-capable notification platform first.' };
  }
  const sent = await injectReply(mapping.tmuxPaneId, text, 'attention', config, mapping);
  return sent
    ? { code: 0, stdout: `Reply sent to session ${sessionId}.` }
    : { code: 1, stdout: `The reply to session ${sessionId} was not delivered.` };
}

export async function attentionCommand(
  args: AttentionArgs,
  options: AttentionOptions = {},
): Promise<AttentionCommandResult> {
  const env = options.env ?? process.env;

  const cwd = options.cwd ?? process.cwd();
  // A reply is offered only where replies are on: the list names `omc attention reply` only then.
  const repliesOn = env.OMC_ATTENTION === '1';
  const panels = panelSessions();
  const result = await collectAttention({
    cwd,
    all: args.all === true,
    env,
    hasPanel: (sessionId) => repliesOn && panels.has(sessionId),
  });
  if (args.refreshCache) {
    writeAttentionCache(result, cwd);
    return { code: 0, stdout: '' };
  }
  return { code: 0, stdout: args.json ? JSON.stringify(result, null, 2) : renderAttentionText(result) };
}
