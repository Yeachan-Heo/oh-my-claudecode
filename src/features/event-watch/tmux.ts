import { createHash } from 'node:crypto';
import { redactTokens } from '../../notifications/redact.js';
import { capturePaneContent, listTmuxPanesStrict } from '../rate-limit-wait/tmux-detector.js';
import type { WatchEmit } from './git.js';

const SAMPLE_LINES = 20;
const MINUTE_MS = 60_000;

export interface PaneSample {
  id: string;
  /** The tail of the pane, as captured. */
  content: string;
}

interface PaneState {
  hash: string;
  changedAtMs: number;
  staleReported: boolean;
  /** Non-empty lines of the last sample. A keyword line is reported when it was not among them. */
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
  return panes.map((pane) => ({ id: pane.id, content: capturePaneContent(pane.id, SAMPLE_LINES) }));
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
 * tail stays the same for `staleMs` is reported once as tmux-stale. When the
 * tail changes, every line that was not in the previous sample and contains a
 * keyword is reported as tmux-keyword, with token values masked. The id holds
 * the sampling time, so the same line that shows up again later is a new event.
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
    const hash = createHash('sha256').update(pane.content).digest('hex');
    const lines = nonEmptyLines(pane.content);
    const previous = state.panes.get(pane.id);

    if (previous === undefined) {
      state.panes.set(pane.id, { hash, changedAtMs: nowMs, staleReported: false, lines: new Set(lines) });
      continue;
    }
    if (previous.hash !== hash) {
      // Every new line counts, not only the last one: a prompt or a status bar may be drawn below the keyword.
      // A keyword line that nothing delivered is left out of the stored lines and clears the hash, so the next
      // sample compares against this one again and reports the line again.
      const seen = new Set(lines);
      let undelivered = false;
      for (const line of lines) {
        if (previous.lines.has(line) || !hasKeyword(line, options.keywords)) continue;
        const outcome = await emit({
          event: 'tmux-keyword',
          eventId: `tmux:${pane.id}:keyword:${nowMs}:${createHash('sha256').update(line).digest('hex')}`,
          projectName: 'tmux',
          detail: `pane ${pane.id}: ${redactTokens(line)}`,
        });
        if (outcome === 'undelivered') {
          seen.delete(line);
          undelivered = true;
        }
      }
      state.panes.set(pane.id, { hash: undelivered ? '' : hash, changedAtMs: nowMs, staleReported: false, lines: seen });
      continue;
    }
    if (!previous.staleReported && nowMs - previous.changedAtMs >= options.staleMs) {
      previous.staleReported = true;
      const minutes = Math.round((nowMs - previous.changedAtMs) / MINUTE_MS);
      await emit({
        event: 'tmux-stale',
        eventId: `tmux:${pane.id}:stale:${previous.changedAtMs}`,
        projectName: 'tmux',
        detail: `pane ${pane.id} unchanged for ${minutes} min`,
      });
    }
  }
  for (const id of [...state.panes.keys()]) {
    if (!present.has(id)) state.panes.delete(id);
  }
}
