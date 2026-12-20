/**
 * Receiver for a speech-to-text daemon's hook. The daemon (swabble) recognises the wake word, cuts
 * it from the text, and runs `omc voice inject "<SWABBLE_PREFIX><text>"`. Text that arrives without
 * SWABBLE_TEXT (another STT tool) is checked against voice.wake.triggers. The text is typed into a
 * pane the same way as `omc voice listen`. The hook contract follows openclaw
 * apps/swabble/README.md (MIT).
 */

import { sendToPaneOutcome } from "../features/rate-limit-wait/tmux-detector.js";
import { sanitizeReplyInput } from "../notifications/reply-listener.js";
import { MAX_AGE_MS, loadAllMappings } from "../notifications/session-registry.js";
import { getCurrentTmuxPaneId } from "../notifications/tmux.js";
import { writeVoicePending } from "./pending.js";
import { lineWakes, readWakeTriggers } from "./wake.js";

export type InjectOutcome = "sent" | "disabled" | "rejected" | "no-pane";

/** Process exit code per outcome: 0 sent, 2 OMC_VOICE is not 1, 3 rejected by a wake trigger, 4 no pane. */
export const INJECT_EXIT_CODES: Record<InjectOutcome, number> = {
  sent: 0,
  disabled: 2,
  rejected: 3,
  "no-pane": 4,
};

/** The config fragment that makes swabble call this command; swabble appends the text as the last argument. */
export const SWABBLE_HOOK_FRAGMENT = { hook: { command: "omc", args: ["voice", "inject"] } };

export interface InjectRequest {
  /** The last positional argument, `<SWABBLE_PREFIX><text>` when the daemon runs the hook. */
  argument?: string;
  /** --text */
  text?: string;
  /** --pane */
  pane?: string;
}

export interface InjectResult {
  outcome: InjectOutcome;
  pane: string | null;
}

/** Text source order: SWABBLE_TEXT, then --text, then the argument without SWABBLE_PREFIX. */
function textFor(request: InjectRequest, env: NodeJS.ProcessEnv): { text: string; checkTriggers: boolean } {
  if (env.SWABBLE_TEXT) return { text: env.SWABBLE_TEXT, checkTriggers: false };
  if (request.text !== undefined) return { text: request.text, checkTriggers: true };
  const argument = request.argument ?? "";
  const prefix = env.SWABBLE_PREFIX ?? "";
  return { text: argument.startsWith(prefix) ? argument.slice(prefix.length) : argument, checkTriggers: true };
}

/** A tmux pane id as tmux prints it (%N). Herdr ids (wN:pM) are not tmux panes and send-keys cannot address them. */
const TMUX_PANE_ID = /^%\d+$/;

/**
 * Pane order: --pane, OMC_VOICE_PANE, the current tmux pane, the pane of the last registry entry younger than
 * MAX_AGE_MS. The last two are best effort: nothing checks that the pane still runs Claude Code.
 */
function paneFor(request: InjectRequest, env: NodeJS.ProcessEnv): string | null {
  if (request.pane) return request.pane;
  const configured = env.OMC_VOICE_PANE?.trim();
  if (configured) return configured;
  const current = getCurrentTmuxPaneId();
  if (current && TMUX_PANE_ID.test(current)) return current;
  // A Herdr context makes getCurrentTmuxPaneId answer with the Herdr id, so read the live tmux pane here.
  const livePane = env.TMUX ? env.TMUX_PANE : undefined;
  if (livePane && TMUX_PANE_ID.test(livePane)) return livePane;
  const now = Date.now();
  const last = loadAllMappings()
    .filter((mapping) => TMUX_PANE_ID.test(mapping.tmuxPaneId) && now - new Date(mapping.createdAt).getTime() < MAX_AGE_MS)
    .at(-1);
  return last ? last.tmuxPaneId : null;
}

/**
 * Types one utterance into a pane and submits it. Throws when the text is empty after sanitizing or when the text may
 * have been typed but its Enter failed (the text is then not retried).
 */
export function injectVoiceText(request: InjectRequest, env: NodeJS.ProcessEnv = process.env): InjectResult {
  if (env.OMC_VOICE !== "1") return { outcome: "disabled", pane: null };

  const { text, checkTriggers } = textFor(request, env);
  const typed = text.trim();
  // Sanitizing can empty a non-blank text (control characters, bidi marks); nothing may be typed then, not even Enter.
  const clean = sanitizeReplyInput(typed);
  if (clean === "") throw new Error("no text: set SWABBLE_TEXT, pass --text or a text argument");
  if (checkTriggers && !lineWakes(typed, readWakeTriggers())) return { outcome: "rejected", pane: null };

  const pane = paneFor(request, env);
  if (pane === null) return { outcome: "no-pane", pane: null };

  const sent = sendToPaneOutcome(pane, clean, true);
  if (sent === "not_attempted") return { outcome: "no-pane", pane };
  if (sent === "unconfirmed") {
    throw new Error(`pane ${pane}: the text may be typed but its Enter failed; not retried`);
  }
  writeVoicePending(Date.now());
  return { outcome: "sent", pane };
}
