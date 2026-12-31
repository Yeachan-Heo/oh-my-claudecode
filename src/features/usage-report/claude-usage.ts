import { basename } from 'path';
import { forEachTranscriptUsage, type UsageRow } from '../../../scripts/lib/transcript-reader.mjs';
import type { UsageEvent } from './codex-usage.js';

/**
 * The usage rows of one Claude Code transcript file, in file order. Lines that are not JSON objects are skipped.
 * A message id keeps its last row, since a message is written again as it streams; a row without a message id always
 * counts, and a record whose content blocks are all unknown still gives its row. A row without tokens is left out. A subagent file
 * (agent-<id>.jsonl) names its rows with its own agent. Throws the file system error when the file cannot be read (ENOENT for a
 * missing file).
 */
export async function readClaudeUsage(file: string): Promise<UsageEvent[]> {
  const rows = new Map<string, UsageEvent | null>();
  await forEachTranscriptUsage(file, (row) => {
    const key = row.messageId !== null
      ? `claude:${row.messageId}`
      : `claude:${row.sessionId ?? '-'}:${row.agent ?? 'main'}:${row.line}`;
    rows.set(key, eventOf(row, key));
  }, { agent: agentOf(file) });
  return [...rows.values()].filter((event): event is UsageEvent => event !== null);
}

// The subagent name of a subagent transcript (agent-<id>), or null for a session transcript.
function agentOf(file: string): string | null {
  const name = basename(file);
  return name.startsWith('agent-') && name.endsWith('.jsonl') ? name.slice(0, -'.jsonl'.length) : null;
}

function eventOf(row: UsageRow, key: string): UsageEvent | null {
  const usage = row.usage;
  const cache = usage.cache_creation;
  const event: UsageEvent = {
    key,
    ts: readableTime(row.ts),
    cwd: row.cwd,
    agent: 'claude',
    model: row.model,
    input: countOf(usage.input_tokens),
    output: countOf(usage.output_tokens),
    cacheCreation: countOf(usage.cache_creation_input_tokens),
    cacheCreation5m: isRecord(cache) ? countOf(cache.ephemeral_5m_input_tokens) : 0,
    cacheRead: countOf(usage.cache_read_input_tokens),
  };
  return event.input + event.output + event.cacheCreation + event.cacheRead > 0 ? event : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// A token count as the transcript wrote it: a finite non-negative number, else 0.
function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function readableTime(value: string | null): string | null {
  return value !== null && Number.isFinite(Date.parse(value)) ? value : null;
}
