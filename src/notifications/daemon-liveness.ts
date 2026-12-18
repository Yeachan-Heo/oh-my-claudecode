/**
 * Tells a busy reply listener from a stalled one (`omc channel status --probe`, OMC_CHANNELS_OPS=1).
 * A daemon whose last poll is more than STALE_POLL_INTERVALS poll intervals old is busy while its CPU time
 * still grows, for up to MAX_EXTENSIONS extra intervals (each logged), and stalled once the CPU time is flat.
 * Nothing is signalled or killed.
 */

import type { ProcessSample } from "../features/proc-sample.js";

export const STALE_POLL_INTERVALS = 3;
export const MAX_EXTENSIONS = 6;

export interface LivenessEvidence {
  pid: number;
  state: string | null;
  wchan: string | null;
  cpuDelta: number;
  rssKb: number | null;
  lastPollAgeMs: number;
}

export type LivenessResult =
  | { verdict: "stopped" }
  | { verdict: "ok"; extensions: number }
  | { verdict: "busy"; extensions: number; evidence: LivenessEvidence }
  | { verdict: "stalled"; evidence: LivenessEvidence };

export interface LivenessDeps {
  readDaemon(): { pid: number | null; lastPollAt: string | null };
  sample(pid: number): ProcessSample | null;
  sleep(ms: number): Promise<void>;
  now(): number;
  log(message: string): void;
}

export async function probeLiveness(deps: LivenessDeps, intervalMs: number): Promise<LivenessResult> {
  const { pid } = deps.readDaemon();
  if (pid === null) return { verdict: "stopped" };

  const staleAfterMs = STALE_POLL_INTERVALS * intervalMs;
  const pollAgeMs = (): number => {
    const { lastPollAt } = deps.readDaemon();
    return lastPollAt === null ? Number.POSITIVE_INFINITY : deps.now() - Date.parse(lastPollAt);
  };

  let previous = deps.sample(pid);
  if (!previous) return { verdict: "stopped" };
  if (pollAgeMs() <= staleAfterMs) return { verdict: "ok", extensions: 0 };

  let extensions = 0;
  for (;;) {
    await deps.sleep(intervalMs);
    const current = deps.sample(pid);
    if (!current) return { verdict: "stopped" };

    const ageMs = pollAgeMs();
    if (ageMs <= staleAfterMs) return { verdict: "ok", extensions };

    const cpuDelta = current.cpuTicks - previous.cpuTicks;
    const evidence: LivenessEvidence = {
      pid,
      state: current.state,
      wchan: current.wchan,
      cpuDelta,
      rssKb: current.rssKb,
      lastPollAgeMs: ageMs,
    };
    if (cpuDelta <= 0) return { verdict: "stalled", evidence };
    if (extensions >= MAX_EXTENSIONS) return { verdict: "busy", extensions, evidence };

    extensions++;
    deps.log(
      `channel probe: poll ${ageMs} ms old, CPU grew by ${cpuDelta} ticks; extension ${extensions}/${MAX_EXTENSIONS}`,
    );
    previous = current;
  }
}
