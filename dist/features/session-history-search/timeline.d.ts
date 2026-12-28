import { type TranscriptRecord } from './transcript.js';
export type TimelineKind = 'prompt' | 'tool' | 'subagent' | 'compaction';
export interface TimelineEvent {
    ts: string | null;
    kind: TimelineKind;
    agent: string | null;
    tool: string | null;
    target: string | null;
    text: string | null;
}
export declare function timelineOf(records: TranscriptRecord[]): TimelineEvent[];
export declare function formatTimeline(events: TimelineEvent[]): string;
