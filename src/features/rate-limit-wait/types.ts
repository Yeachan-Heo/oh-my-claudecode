/**
 * Rate Limit Wait - Type Definitions
 *
 * Types for the rate limit auto-resume daemon.
 * Reference: https://github.com/EvanOman/cc-wait
 */

import type { UsageErrorReason } from '../../hud/types.js';

export interface RateLimitStatus {
  /** Whether rate limited on 5-hour window */
  fiveHourLimited: boolean;
  /** Whether rate limited on weekly window */
  weeklyLimited: boolean;
  /** Whether rate limited on monthly window (if available from API) */
  monthlyLimited: boolean;
  /** Combined: true if any limit is hit */
  isLimited: boolean;
  /** When 5-hour limit resets */
  fiveHourResetsAt: Date | null;
  /** When weekly limit resets */
  weeklyResetsAt: Date | null;
  /** When monthly limit resets (if available from API) */
  monthlyResetsAt: Date | null;
  /** When every exhausted window has reset; null when one of them has no known reset time */
  nextResetAt: Date | null;
  /** Time until reset in milliseconds */
  timeUntilResetMs: number | null;
  /** Latest 5-hour usage percentage if available */
  fiveHourPercent?: number;
  /** Latest weekly usage percentage if available */
  weeklyPercent?: number;
  /** Latest monthly usage percentage if available */
  monthlyPercent?: number;
  /** Error reason from the underlying usage API call, if any */
  apiErrorReason?: UsageErrorReason;
  /** Whether the returned usage data came from stale cache */
  usingStaleData?: boolean;
  /** Last check timestamp */
  lastCheckedAt: Date;
}

export interface TmuxPane {
  /** Pane ID (e.g., "%0") */
  id: string;
  /** Session name */
  session: string;
  /** Window index */
  windowIndex: number;
  /** Window name */
  windowName: string;
  /** Pane index within window */
  paneIndex: number;
  /** Incarnation of the tmux server (pid and start time), set only by a listing that asks for it */
  server?: string;
  /** Private tmux endpoint (`-S` path) of the server that lists the pane; undefined for the default server */
  socket?: string;
  /** Pane title (if set) */
  title?: string;
  /** Whether this pane is currently active */
  isActive: boolean;
}

export interface PaneAnalysisResult {
  /** Whether this pane appears to have Claude Code */
  hasClaudeCode: boolean;
  /** Whether rate limit message is visible */
  hasRateLimitMessage: boolean;
  /** Whether the pane appears blocked (waiting for input) */
  isBlocked: boolean;
  /** Detected rate limit type if any */
  rateLimitType?: 'five_hour' | 'weekly' | 'unknown';
  /** Confidence level (0-1) */
  confidence: number;
}

export interface BlockedPane extends TmuxPane {
  /** Analysis result for this pane */
  analysis: PaneAnalysisResult;
  /** When this pane was first detected as blocked */
  firstDetectedAt: Date;
  /** Whether resume has been attempted */
  resumeAttempted: boolean;
  /** Whether resume was successful */
  resumeSuccessful?: boolean;
}

export interface DaemonState {
  /** Whether daemon is running */
  isRunning: boolean;
  /** Process ID if running */
  pid: number | null;
  /** omc version the daemon runs; recorded only while OMC_DAEMON_HANDOFF=1 */
  version?: string;
  /** When the restart notice (a newer OMC is installed) was last written to the log; a new one waits 24 hours. */
  restartNoticeAt?: string;
  /** When daemon started */
  startedAt: Date | null;
  /** Last poll timestamp */
  lastPollAt: Date | null;
  /** Current rate limit status */
  rateLimitStatus: RateLimitStatus | null;
  /** Last confirmed quota exhaustion; retained across unavailable/degraded observations */
  lastConfirmedLimited?: boolean;
  /** Fingerprint of the Claude profile associated with the saved quota state */
  usageProfileHash?: string;
  /** A confirmed clear is waiting for a conclusive pane revalidation */
  resumePending?: boolean;
  /** Currently tracked blocked panes */
  blockedPanes: BlockedPane[];
  /** Panes that have been resumed (to avoid re-sending) */
  resumedPaneIds: string[];
  /** Total resume attempts */
  totalResumeAttempts: number;
  /** Successful resume count */
  successfulResumes: number;
  /** Error count */
  errorCount: number;
  /** Last error message */
  lastError?: string;
}

export const DEFAULT_POLL_INTERVAL_SECONDS = 60;

export interface DaemonConfig {
  /** Polling interval in milliseconds (default: 60000 = 1 minute) */
  pollIntervalMs?: number;
  /** Number of pane lines to capture for analysis (default: 15) */
  paneLinesToCapture?: number;
  /** Whether to log verbose output (default: false) */
  verbose?: boolean;
  /** State file path (default: XDG-aware global OMC state path) */
  stateFilePath?: string;
  /** PID file path (default: XDG-aware global OMC state path) */
  pidFilePath?: string;
  /** Log file path (default: XDG-aware global OMC state path) */
  logFilePath?: string;
}

export interface ResumeResult {
  /** Pane ID */
  paneId: string;
  /** Whether resume was successful */
  success: boolean;
  /** Error message if failed */
  error?: string;
  /** Timestamp */
  timestamp: Date;
}

export interface DaemonCommand {
  action: 'start' | 'stop' | 'status' | 'detect';
  options?: DaemonConfig;
}

export interface DaemonResponse {
  success: boolean;
  message: string;
  state?: DaemonState;
  error?: string;
}
