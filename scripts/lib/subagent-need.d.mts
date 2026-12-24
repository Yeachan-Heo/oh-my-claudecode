export interface SubagentNeedText {
  question: string;
  options: string[];
}

export interface SubagentNeed extends SubagentNeedText {
  agentId: string;
}

export const NEED_REMINDER_MAX_BYTES: number;
export const NEED_START_HINT: string;

export function parseNeed(text: unknown, literals?: string[]): SubagentNeedText | null;
export function needReminder(need: { agentId: string; question: string; options?: string[] }, literals?: string[]): string;
export function recordSubagentNeed(sessionDir: string, agentId: string, need: SubagentNeedText): boolean;
export function takeSubagentNeeds(sessionDir: string, maxChars?: number, literals?: string[]): SubagentNeed[];
export function claimForegroundNeed(sessionDir: string, agentId: string): boolean;
