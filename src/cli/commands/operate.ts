import { statSync } from "node:fs";
import { analyzePaneContent, capturePaneContent, isPaneAlive } from "../../features/rate-limit-wait/tmux-detector.js";
import { getOmcRoot } from "../../lib/worktree-paths.js";
import { sessionMarkerForPane } from "../../operate/session-link.js";
import { classifyPane, observePane } from "../../team/pane-readiness.js";

export interface OperateObserveOptions {
  cwd: string;
  pane: string;
  json?: boolean;
  out?: (line: string) => void;
}

function transcriptAgeSec(transcriptPath: string | null): number | null {
  if (!transcriptPath) return null;
  try {
    return Math.round((Date.now() - statSync(transcriptPath).mtimeMs) / 1000);
  } catch {
    return null;
  }
}

/**
 * `omc operate observe` — prints what the pane shows and which session runs in it. Sends nothing to the pane.
 * Exit code 0 when the pane is linked to a session, 1 when it is blocked.
 */
export function operateObserve({ cwd, pane, json = false, out = console.log }: OperateObserveOptions): number {
  const marker = sessionMarkerForPane(getOmcRoot(cwd), pane);
  const content = capturePaneContent(pane, 40);
  const observed = {
    pane,
    status: marker ? "observed" : "blocked",
    ...(marker ? {} : { reason: `no session start marker names pane ${pane}` }),
    paneAlive: isPaneAlive(pane),
    paneState: classifyPane(observePane(content, "claude")).kind,
    analysis: analyzePaneContent(content),
    sessionId: marker?.sessionId ?? null,
    transcriptPath: marker?.transcriptPath ?? null,
    transcriptAgeSec: transcriptAgeSec(marker?.transcriptPath ?? null),
  };
  if (json) {
    out(JSON.stringify(observed));
  } else {
    const session = observed.sessionId ? `session ${observed.sessionId}` : observed.reason;
    out(`${pane}: ${observed.status} (${session}); pane ${observed.paneAlive ? "alive" : "dead"}, state ${observed.paneState}`);
  }
  return marker ? 0 : 1;
}
