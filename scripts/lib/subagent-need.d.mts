export interface SubagentNeedText {
  question: string;
  options: string[];
}

export interface SubagentNeed extends SubagentNeedText {
  agentId: string;
}

export const NEED_REMINDER_MAX_BYTES: number;
export const NEED_START_HINT: string;

export function parseNeed(text: unknown): SubagentNeedText | null;
export function needReminder(need: { agentId: string; question: string; options?: string[] }): string;
export function recordSubagentNeed(omcRoot: string, sessionId: string, agentId: string, need: SubagentNeedText): boolean;
export function takeSubagentNeeds(omcRoot: string, sessionId: string): SubagentNeed[];
export function claimForegroundNeed(omcRoot: string, sessionId: string, agentId: string): boolean;
