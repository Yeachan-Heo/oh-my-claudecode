import { createHash } from 'node:crypto';
import { redactTokens } from '../../notifications/redact.js';
import { capturePaneContentStrict, listTmuxPanesStrict } from '../rate-limit-wait/tmux-detector.js';
import type { WatchEmit } from './git.js';

const SAMPLE_LINES = 20;
const MINUTE_MS = 60_000;

export interface PaneSample {
  id: string;
  /** The tail of the pane as captured; null when the read failed, and then the pane keeps its stored state. */
  content: string | null;
}

interface PaneState {
  hash: string;
  changedAtMs: number;
  staleReported: boolean;
  /** Non-empty lines delivered by the last sample. A keyword line is reported when it is not among them. */
  lines: ReadonlySet<string>;
}

export interface TmuxState {
  panes: Map<string, PaneState>;
}

export interface TmuxOptions {
  /** A pane whose tail is unchanged this long is reported once. */
  staleMs: number;
  /** A new line that contains one of these words is reported. */
  keywords: readonly string[];
}

export function createTmuxState(): TmuxState {
  return { panes: new Map() };
}

/** The panes of the tmux server now; null when tmux is not available. */
export function sampleTmuxPanes(): PaneSample[] | null {
  const panes = listTmuxPanesStrict();
  if (panes === null) return null;
  return panes.map((pane) => ({ id: pane.id, content: capturePaneContentStrict(pane.id, SAMPLE_LINES) }));
}

function nonEmptyLines(content: string): string[] {
  return content.split('\n').map((line) => line.trimEnd()).filter((line) => line !== '');
}

function hasKeyword(line: string, keywords: readonly string[]): boolean {
  const lower = line.toLowerCase();
  return keywords.some((keyword) => keyword !== '' && lower.includes(keyword.toLowerCase()));
}

/**
 * One sampling pass. A pane seen for the first time is a baseline. A pane whose
 * tail stays the same for `staleMs` is reported once as tmux-stale. Every line
 * that is not among the lines delivered by the previous sample and contains a
 * keyword is reported as tmux-keyword, with token values masked; a line that
 * nothing delivered is retried on the next sample, even when the pane did not
 * change. The keyword id holds the sampling time, so the same line that shows up
 * again later is a new event. A pane whose read failed keeps its stored state.
 */
export async function observeTmuxPanes(
  state: TmuxState,
  panes: readonly PaneSample[],
  nowMs: number,
  options: TmuxOptions,
  emit: WatchEmit,
): Promise<void> {
  const present = new Set<string>();
  for (const pane of panes) {
    present.add(pane.id);
    if (pane.content === null) continue;
    const hash = createHash('sha256').update(pane.content).digest('hex');
    const lines = nonEmptyLines(pane.content);
    const previous = state.panes.get(pane.id);

    if (previous === undefined) {
      state.panes.set(pane.id, { hash, changedAtMs: nowMs, staleReported: false, lines: new Set(lines) });
      continue;
    }
    const changed = previous.hash !== hash;
    // Every new line counts, not only the last one: a prompt or a status bar may be drawn below the keyword.
    const delivered = new Set(lines);
    for (const line of lines) {
      if (previous.lines.has(line) || !hasKeyword(line, options.keywords)) continue;
      const outcome = await emit({
        event: 'tmux-keyword',
        eventId: `tmux:${pane.id}:keyword:${nowMs}:${createHash('sha256').update(line).digest('hex')}`,
        projectName: 'tmux',
        detail: `pane ${pane.id}: ${redactTokens(line)}`,
      });
      if (outcome === 'undelivered') delivered.delete(line);
    }
    // The stale clock runs from the last change of the tail; a retry of a keyword does not restart it.
    const changedAtMs = changed ? nowMs : previous.changedAtMs;
    let staleReported = changed ? false : previous.staleReported;
    if (!changed && !staleReported && nowMs - changedAtMs >= options.staleMs) {
      const minutes = Math.round((nowMs - changedAtMs) / MINUTE_MS);
      const outcome = await emit({
        event: 'tmux-stale',
        eventId: `tmux:${pane.id}:stale:${changedAtMs}`,
        projectName: 'tmux',
        detail: `pane ${pane.id} unchanged for ${minutes} min`,
      });
      // Only a report that something handled counts as reported; an undelivered one is sent again.
      staleReported = outcome !== 'undelivered';
    }
    state.panes.set(pane.id, { hash, changedAtMs, staleReported, lines: delivered });
  }
  for (const id of [...state.panes.keys()]) {
    if (!present.has(id)) state.panes.delete(id);
  }
}
