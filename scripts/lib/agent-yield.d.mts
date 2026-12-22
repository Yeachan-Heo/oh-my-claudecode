/** A declared output schema of the supported subset (see parseAgentDeclaration). */
export type YieldSchema = Record<string, unknown>;

/** The declaration of an Agent call: an output schema, a list of steps, or a workpool. */
export interface YieldDeclaration {
  schema?: YieldSchema;
  steps?: string[];
  step?: number;
  workpool?: string[];
}

/** The terminal result, or one workpool item, as saved in a record. */
export interface YieldEntry {
  failed: boolean;
  data?: unknown;
  error?: unknown;
}

/** The saved record of the structured result of one agent. */
export interface YieldRecord {
  schema: string;
  session_id: string;
  agent_id: string;
  declaration: YieldDeclaration | null;
  terminal: YieldEntry | null;
  sections: Record<string, unknown>;
  items: Record<string, YieldEntry>;
  schema_failures: number;
  schema_overridden: boolean;
}

/** The result of applying one agent_yield call: the record to save, and the refusal or the note shown to the model. */
export interface YieldOutcome {
  record: YieldRecord;
  refusal?: string;
  note?: string;
}

/** The structured value of a record, as saved on the result of the agent. */
export interface StructuredYield {
  schema_overridden: boolean;
  data?: unknown;
  error?: unknown;
  sections?: Record<string, unknown>;
  workpool?: Record<string, YieldEntry>;
}

/** The parse of the declaration blocks of an Agent prompt: undefined when there is no block. */
export type AgentDeclarationParse = undefined | { refusal: string } | { prompt: string; declaration: YieldDeclaration };

export const YIELD_RECORD_DIR: string;
export const PENDING_DIR: string;
export const PENDING_TTL_MS: number;
export const DECLARATION_MAX_BYTES: number;
export const YIELD_VALUE_MAX_BYTES: number;
export const STEPS_MIN: number;
export const STEPS_MAX: number;
export const YIELD_RECORD_SCHEMA: string;
export const SCHEMA_RETRY_LIMIT: number;
export const SCHEMA_REASON_MAX_BYTES: number;

export function yieldRecordFile(omcRoot: string, sessionId: string, agentId: string): string | undefined;
export function readYieldRecord(file: string): YieldRecord | undefined;
export function remainingKeys(record: YieldRecord): number[];
export function applyYield(record: YieldRecord, input: unknown): YieldOutcome;
export function structuredOf(record: YieldRecord | undefined): StructuredYield | undefined;
export function recordYield(
  omcRoot: string,
  sessionId: string,
  agentId: string,
  input: unknown,
): { refusal?: string; note?: string } | undefined;
export function parseAgentDeclaration(prompt: string): AgentDeclarationParse;
export function renderStep(declaration: YieldDeclaration, index: number): string;
export function renderPrompt(prompt: string, declaration: YieldDeclaration): string;
export function declarePending(omcRoot: string, sessionId: string, subagentType: unknown, declaration: YieldDeclaration): void;
export function adoptPendingDeclaration(omcRoot: string, sessionId: string, agentId: string, agentType: unknown): boolean;
export function advanceAgentStep(omcRoot: string, sessionId: string, agentId: string): string | undefined;
export function yieldPendingOf(omcRoot: string, sessionId: string, agentId: string): boolean;
