/**
 * The contract between the phone and the Claude Code session that answers it. The phone knows only these four calls;
 * the driver that implements them decides how the session is started, woken and read.
 */
import type { PhoneConfig } from './config.js';

export type NotReadyReason = 'untrusted' | 'limit' | 'blocked' | 'busy' | 'start_failed' | 'claude_too_old';

export type Readiness = { ok: true } | { ok: false; reason: NotReadyReason; hint: string };

export interface DriverContext {
  /** Name of the background session: `omc-phone` for a call, `omc-phone-try` for a trial. */
  sessionName: string;
  sessionDir: string;
  bridgeDir: string;
  /** Path of bin/omc-phone-bridge. */
  bridgeCommand: string;
  config: PhoneConfig;
  env: NodeJS.ProcessEnv;
  purpose: 'call' | 'try';
}

export interface SessionDriver {
  prepare(ctx: DriverContext): Promise<void>;
  ensureWaiting(ctx: DriverContext, waits: { liveMs: number; startMs: number }): Promise<Readiness>;
  status(ctx: DriverContext): Promise<'waiting' | 'working' | 'blocked' | 'absent'>;
  stop(ctx: DriverContext): Promise<void>;
}
