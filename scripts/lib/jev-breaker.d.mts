export interface BreakerSettings {
  breaker: boolean;
  maxRpm: number | undefined;
  dir: string;
  /** Parent of the per-endpoint directories (also holds the openings log). */
  base?: string;
  /** OMC_JEV_BREAKER_TIMEOUT_LOW=1: no-response failures are counted by point priority (scope low). */
  timeoutLow?: boolean;
  /** Pause after a breaker write in milliseconds (tests only; default 50). */
  settleMs?: number;
  /** OMC_JEV_HOOK_DEADLINE (epoch ms): the hook kills this resolver 100 ms later, so a breaker write ends before that. */
  hookDeadline?: number;
}

export interface OpenBreaker {
  until: number;
  reason: string;
  since: number;
  /** "low": only low-priority points wait (OMC_JEV_BREAKER_TIMEOUT_LOW). */
  scope?: 'low';
  /** Start of the stretch in which every point waited. */
  since_all?: number;
}

export interface FailureClass {
  reason: string;
  opens: boolean;
  seconds?: number;
}

export type AdmissionSkip =
  | { mode: 'circuit-open'; breaker: OpenBreaker }
  | { mode: 'cap'; priority: string; count: number; threshold: number; limit: number };

export const BREAKER_SECONDS: { transient: number; account: number; noResponse: number };
export const BREAKER_MAX_SECONDS: number;
export const POINT_PRIORITY: Readonly<Record<string, 'high' | 'medium' | 'low'>>;
export const PRIORITY_SHARE: Readonly<Record<'high' | 'medium' | 'low', number>>;

export function pointPriority(point: string): 'high' | 'medium' | 'low';
export function thresholdFor(limit: number, point: string): number;
export function parseMaxRpm(raw: string | undefined): number | undefined;
export function breakerSettings(env: NodeJS.ProcessEnv, endpoint: string, apiKey: string | null | undefined): BreakerSettings | undefined;
export function readBreaker(settings: BreakerSettings | undefined, now?: number): OpenBreaker | undefined;
export function retryAfterSeconds(value: string | null | undefined, now?: number): number | undefined;
export const RETRY_BODY_MAX_CHARS: number;
export function retryAfterFromBody(text: string | undefined): number | undefined;
export function classifyFailure(
  failure: { status?: number; retryAfter?: string | null; body?: string; noResponse?: boolean } | undefined,
  now?: number,
): FailureClass | undefined;
export function failureLogFields(
  settings: BreakerSettings | undefined,
  failure: { status?: number; retryAfter?: string | null; body?: string; noResponse?: boolean } | undefined,
  granted?: number,
  classified?: FailureClass,
): {
  error?: { status: number | null; kind: string; retry_s?: number };
  rpm?: { count: number; limit: number };
};
export function recordFailure(settings: BreakerSettings | undefined, failure: FailureClass | undefined, now?: number, point?: string): OpenBreaker | undefined;
export function breakerCovers(breaker: OpenBreaker | undefined, point: string | undefined): boolean;
export function noticeWanted(breaker: OpenBreaker | undefined): boolean;
export function openingsDirOf(settings: BreakerSettings): string;
export function minuteKey(now?: number): string;
export function grantedThisMinute(settings: BreakerSettings, now?: number): number;
export function reserveRequest(
  settings: BreakerSettings | undefined,
  point: string,
  now?: number,
): { ok: boolean; priority?: string; count?: number; threshold?: number; limit?: number };
export function admitRequest(settings: BreakerSettings | undefined, point: string, now?: number): { skip?: AdmissionSkip; granted?: number };
export function skipLogFields(skip: AdmissionSkip): {
  reason: string;
  until?: string;
  priority?: string;
  rpm?: { count: number; threshold: number; limit: number };
};
export function outageMessage(breaker: OpenBreaker): string;
export function claimOutageNotice(
  settings: BreakerSettings | undefined,
  sessionId: string | undefined,
  breaker: OpenBreaker | undefined,
  now?: number,
): string | undefined;
export function diagEnabled(env?: Record<string, string | undefined>): boolean;
export function diag(
  env: Record<string, string | undefined>,
  logDir: string | undefined,
  row: object,
  rotate?: (path: string) => void,
): void;
