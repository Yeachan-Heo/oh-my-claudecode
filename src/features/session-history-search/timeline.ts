import { SUBAGENT_TOOLS, timeOf, type TranscriptRecord } from './transcript.js';

export type TimelineKind = 'prompt' | 'tool' | 'subagent' | 'compaction';

export interface TimelineEvent {
  ts: string | null;
  kind: TimelineKind;
  agent: string | null;
  tool: string | null;
  target: string | null;
  text: string | null;
}

const PREVIEW_CHARS = 120;

// Prompts, tool calls, subagent calls and compaction boundaries in time order (ties keep file order).
export function timelineOf(records: TranscriptRecord[]): TimelineEvent[] {
  const events: TimelineEvent[] = [];
  for (const record of records) {
    for (const entry of record.entries) {
      if (entry.kind === 'user') {
        events.push({ ts: entry.ts, kind: 'prompt', agent: entry.agent, tool: null, target: null, text: entry.text });
      } else if (entry.kind === 'compaction') {
        events.push({ ts: entry.ts, kind: 'compaction', agent: entry.agent, tool: null, target: null, text: null });
      } else if (entry.kind === 'tool_use') {
        const kind: TimelineKind = entry.tool !== null && SUBAGENT_TOOLS.has(entry.tool) ? 'subagent' : 'tool';
        events.push({ ts: entry.ts, kind, agent: entry.agent, tool: entry.tool, target: entry.target, text: null });
      }
    }
  }
  return events
    .map((event, index) => ({ event, index, time: timeOf(event.ts) }))
    .sort((a, b) => a.time - b.time || a.index - b.index)
    .map((item) => item.event);
}

function detailOf(event: TimelineEvent): string {
  if (event.kind === 'prompt') {
    const compacted = (event.text ?? '').replace(/\s+/g, ' ').trim();
    return compacted.length > PREVIEW_CHARS ? `${compacted.slice(0, PREVIEW_CHARS)}…` : compacted;
  }
  if (event.kind === 'compaction') return 'context compacted';
  return event.target ? `${event.tool} ${event.target}` : `${event.tool}`;
}

export function formatTimeline(events: TimelineEvent[]): string {
  return events
    .map((event) => `${event.ts ?? 'unknown time'} [${event.kind}]${event.agent ? ` (${event.agent})` : ''} ${detailOf(event)}`)
    .join('\n');
}
