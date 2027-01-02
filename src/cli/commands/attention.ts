/**
 * `omc attention` - the sessions and OMC items that wait for you. The list needs no switch; replies into a session and the
 * HUD cache stay behind OMC_ATTENTION=1.
 */
import {
  collectAttention,
  HOST_NOTICE,
  sessionHostState,
  writeAttentionCache,
  type AttentionItem,
  type AttentionResult,
} from '../../features/attention/index.js';
import { attentionItemLines, collectOverview, renderOverviewText } from '../../features/attention/overview.js';
import { collectMachines, renderMachinesText } from '../../features/attention/machines.js';
import { loadSshHosts } from '../../lib/ssh-hosts.js';
import { terminalText } from '../../lib/terminal-text.js';
import { plainAskText } from '../../../scripts/lib/wishlist.mjs';
import { loadAllMappings } from '../../notifications/session-registry.js';

export interface AttentionArgs {
  json?: boolean;
  all?: boolean;
  /** List every Claude session and team worker by directory, with its state (the overview). */
  agents?: boolean;
  /** With `agents`: leave out the sessions switched off-record and count them in `hidden_off_record`. */
  excludeOffRecord?: boolean;
  /**
   * The computers of the ssh registry to list beside this one, by name; null means every registered computer. Implies
   * `agents`. Each name is checked against the registry before any connection is made.
   */
  hosts?: string[] | null;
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
      for (const item of items) lines.push(...attentionItemLines(item));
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
  const hasPanel = (sessionId: string): boolean => repliesOn && panels.has(sessionId);
  if (args.hosts !== undefined) {
    const listed = args.hosts?.map((name) => name.trim()).filter((name) => name !== '') ?? [];
    const names = listed.length === 0 ? null : [...new Set(listed)];
    const hosts = loadSshHosts();
    const registry = hosts.map((host) => host.name);
    if (names !== null) {
      const unknown = names.find((name) => !registry.includes(name));
      if (unknown !== undefined) {
        const known = registry.length > 0 ? registry.join(', ') : '(none)';
        return { code: 1, stdout: `No ssh host named ${terminalText(unknown)}. Known: ${known}` };
      }
    }
    const overview = await collectOverview({ cwd, env, hasPanel, excludeOffRecord: args.excludeOffRecord === true });
    const machines = await collectMachines(names, overview, hosts);
    const stdout = args.json
      ? JSON.stringify({ schema_version: 1, machines }, null, 2)
      : renderMachinesText(machines);
    return { code: 0, stdout };
  }
  if (args.agents === true) {
    const overview = await collectOverview({ cwd, env, hasPanel, excludeOffRecord: args.excludeOffRecord === true });
    return { code: 0, stdout: args.json ? JSON.stringify(overview, null, 2) : renderOverviewText(overview) };
  }
  const result = await collectAttention({
    cwd,
    all: args.all === true,
    env,
    hasPanel,
  });
  if (args.refreshCache) {
    writeAttentionCache(result, cwd);
    return { code: 0, stdout: '' };
  }
  return { code: 0, stdout: args.json ? JSON.stringify(result, null, 2) : renderAttentionText(result) };
}
