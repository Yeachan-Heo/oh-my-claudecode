import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { analyzePaneContent } from '../../features/rate-limit-wait/tmux-detector.js';
import { classifyPane, observePane } from '../../team/pane-readiness.js';
import { API_ERROR_PATTERN, PANE_CLASSES, QUIET_AFTER_MS, classify, hasLiveLimitMenu, screenAsksForInput, type PaneObservation } from '../classify.js';
import type { TranscriptEntry } from '../transcript.js';

const CORPUS = join(fileURLToPath(new URL('.', import.meta.url)), 'fixtures', 'pane-frames');

interface CorpusEntry {
  file: string;
  class: string;
  source: 'recorded' | 'migrated' | 'synthetic';
  origin: string;
  alive: boolean;
  pane_unchanged_ms: number;
  transcript_unchanged_ms: number | null;
  last_entry: TranscriptEntry;
}

const manifest = JSON.parse(readFileSync(join(CORPUS, 'manifest.json'), 'utf8')) as CorpusEntry[];

function observationFor(content: string, fields: Omit<PaneObservation, 'content' | 'state' | 'analysis' | 'paneAlive'> & { paneAlive: boolean }): PaneObservation {
  return {
    ...fields,
    content,
    state: classifyPane(observePane(content, 'claude')),
    analysis: analyzePaneContent(content),
  };
}

describe('pane classifier on the operate corpus', () => {
  it('has at least one frame for each of the 8 classes', () => {
    expect(new Set(manifest.map((entry) => entry.class))).toEqual(new Set(PANE_CLASSES));
  });

  it.each(manifest)('classifies $file as its recorded class', (entry) => {
    const content = readFileSync(join(CORPUS, entry.file), 'utf8');
    const observation = observationFor(content, {
      paneAlive: entry.alive,
      paneUnchangedMs: entry.pane_unchanged_ms,
      transcriptUnchangedMs: entry.transcript_unchanged_ms,
      lastEntry: entry.last_entry,
    });
    expect(classify(observation)).toBe(entry.class);
  });

  it('marks every frame with its source, and a synthetic frame with the pattern it follows', () => {
    for (const entry of manifest) {
      expect(['recorded', 'migrated', 'synthetic']).toContain(entry.source);
      if (entry.source === 'synthetic') {
        expect(entry.origin).toMatch(/^src\/.+\.(ts|mjs):[A-Za-z_]+$/);
      }
    }
  });
});

describe('pane classifier rules', () => {
  const idle = '❯ \n';

  it('keeps a pane working while it changed within the quiet window', () => {
    const observation = observationFor(idle, {
      paneAlive: true,
      paneUnchangedMs: QUIET_AFTER_MS - 1,
      transcriptUnchangedMs: QUIET_AFTER_MS - 1,
      lastEntry: 'assistant_text',
    });
    expect(classify(observation)).toBe('working');
  });

  it('reaches completed exactly at the quiet threshold', () => {
    const observation = observationFor(idle, {
      paneAlive: true,
      paneUnchangedMs: QUIET_AFTER_MS,
      transcriptUnchangedMs: QUIET_AFTER_MS,
      lastEntry: 'assistant_text',
    });
    expect(classify(observation)).toBe('completed');
  });

  it('calls a quiet pane without a transcript stalled, never completed', () => {
    const observation = observationFor(idle, {
      paneAlive: true,
      paneUnchangedMs: QUIET_AFTER_MS * 2,
      transcriptUnchangedMs: null,
      lastEntry: 'none',
    });
    expect(classify(observation)).toBe('stalled');
  });

  it('reports a dead pane before anything else on the screen', () => {
    const observation = observationFor("You've hit your limit · resets 5pm", {
      paneAlive: false,
      paneUnchangedMs: 0,
      transcriptUnchangedMs: null,
      lastEntry: 'none',
    });
    expect(classify(observation)).toBe('pane_dead');
  });

  const changing = { paneAlive: true, paneUnchangedMs: 0, transcriptUnchangedMs: 0, lastEntry: 'other' as const };
  const quiet = { paneAlive: true, paneUnchangedMs: QUIET_AFTER_MS, transcriptUnchangedMs: QUIET_AFTER_MS, lastEntry: 'other' as const };
  const filler = Array.from({ length: 20 }, (_, index) => `output line ${index}`);

  it('does not read a provider error from earlier output: a quiet pane with it above the last lines is stalled', () => {
    const content = ['API Error: 529 {"type":"error"}', ...filler, '❯ '].join('\n') + '\n';
    expect(classify(observationFor(content, quiet))).toBe('stalled');
  });

  it('keeps a changing pane working when a provider error is in its last lines', () => {
    const content = 'Claude Code\nAPI Error: 529 {"type":"error"}\n❯ \n';
    expect(classify(observationFor(content, changing))).toBe('working');
  });

  it('classifies a provider error at the bottom of a quiet pane as api_error', () => {
    const content = 'Claude Code\nAPI Error: 529 {"type":"error"}\n❯ \n';
    expect(classify(observationFor(content, quiet))).toBe('api_error');
  });

  it('classifies a quiet pane as api_error when the transcript holds a provider error row, even off screen', () => {
    expect(classify(observationFor(idle, { ...quiet, lastEntry: 'api_error' }))).toBe('api_error');
  });

  it('classifies a quiet pane as context_full when the transcript holds a too-long error row', () => {
    expect(classify(observationFor(idle, { ...quiet, lastEntry: 'context_full' }))).toBe('context_full');
  });

  it('does not read a question from earlier output as a waiting prompt', () => {
    const content = ['(y/n)', ...filler, '❯ '].join('\n') + '\n';
    expect(classify(observationFor(content, quiet))).toBe('stalled');
  });

  it('does not match the bare api_error token that the classifier source itself contains', () => {
    expect(API_ERROR_PATTERN.test('const pattern = API_ERROR_PATTERN;')).toBe(false);
    expect(API_ERROR_PATTERN.test('API Error: 529 {"type":"error"}')).toBe(true);
  });

  it('calls a finished turn completed even when its summary names api_error', () => {
    const content = 'Claude Code\nAdded api_error classification to the operate loop.\n❯ \n';
    const finished = { ...quiet, lastEntry: 'assistant_text' as const };
    expect(classify(observationFor(content, finished))).toBe('completed');
  });

  it('does not read context_full from the summary of a finished turn', () => {
    const content = 'Claude Code\nThe fix covers the prompt is too long case.\n❯ \n';
    const finished = { ...quiet, lastEntry: 'assistant_text' as const };
    expect(classify(observationFor(content, finished))).toBe('completed');
  });

  it('keeps a quiet pane working while its transcript still changes, as in a long tool run', () => {
    const observation = observationFor(idle, {
      paneAlive: true,
      paneUnchangedMs: QUIET_AFTER_MS,
      transcriptUnchangedMs: 0,
      lastEntry: 'other',
    });
    expect(classify(observation)).toBe('working');
  });

  it('waits on a quiet trust dialog', () => {
    const content = 'Do you trust the files in this folder?\n❯ No, exit\n  Yes, proceed\n';
    expect(classify(observationFor(content, quiet))).toBe('awaiting_input');
  });

  it('keeps a changing pane working when a question is in its last lines, and waits on a quiet one', () => {
    const content = 'Claude Code\nDo you want to make this edit to parser.ts?\n❯ 1. Yes\n  2. No\n';
    expect(classify(observationFor(content, changing))).toBe('working');
    expect(classify(observationFor(content, quiet))).toBe('awaiting_input');
  });

  it('waits on a window the transcript shows open, whatever the screen says, even while the pane changes', () => {
    const content = 'Claude Code\nWhich parser should the fix change?\n❯ 1. Parser A\n  2. Parser B\n';
    expect(classify(observationFor(content, { ...changing, lastEntry: 'window_open' }))).toBe('awaiting_input');
  });

  it('does not call a talk about rate limits rate_limited on a changing pane', () => {
    const talk = 'Claude Code\nThe rate limit handling now needs the live menu.\n❯ \n';
    expect(analyzePaneContent(talk).isBlocked).toBe(true);
    expect(classify(observationFor(talk, changing))).toBe('working');
  });

  it('does not call a finished turn that talks about rate limits rate_limited', () => {
    const talk = 'Claude Code\nThe rate limit handling now needs the live menu.\n❯ \n';
    expect(analyzePaneContent(talk).isBlocked).toBe(true);
    expect(classify(observationFor(talk, { ...quiet, lastEntry: 'assistant_text' }))).toBe('completed');
  });

  it('reads a limit screen with its live menu as rate_limited', () => {
    const screen = "Claude Code\nYou've hit your limit · resets 5pm\nWhat do you want to do?\n❯ 1. Stop and wait for limit to reset\n  2. Upgrade your plan\nEnter to confirm · Esc to cancel\n";
    expect(analyzePaneContent(screen).isBlocked).toBe(true);
    expect(classify(observationFor(screen, changing))).toBe('rate_limited');
  });

  it('classifies the transcript limit row as rate_limited without a menu, so the loop has no key to send', () => {
    const screen = "Claude Code\nYou've hit your limit · resets 5pm\n❯ \n";
    const observation = observationFor(screen, { ...changing, lastEntry: 'usage_limit' });
    expect(classify(observation)).toBe('rate_limited');
    expect(hasLiveLimitMenu(observation)).toBe(false);
  });

  it('waits on an AskUserQuestion whose first option reads Retry, though its screen has a live limit menu', () => {
    const screen = "Claude Code\nYou've hit your limit · resets 5pm\n❯ 1. Retry now\nEnter to confirm · Esc to cancel\n";
    const observation = observationFor(screen, { ...changing, lastEntry: 'window_open' });
    expect(hasLiveLimitMenu(observation)).toBe(true);
    expect(classify(observation)).toBe('awaiting_input');
  });

  it('does not read a numbered list about limits as a live menu while the turn runs', () => {
    const screen = 'Claude Code\nThe rate limit handling offers three options:\n1. Retry later\n2. Switch model\n3. Wait for the reset\n❯ \n';
    const observation = observationFor(screen, changing);
    expect(observation.analysis.isBlocked).toBe(true);
    expect(hasLiveLimitMenu(observation)).toBe(false);
    expect(classify(observation)).toBe('working');
  });

  it('finds a question at once for the start prompt, while a changing pane is still working', () => {
    const content = 'Claude Code\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n';
    const observation = observationFor(content, changing);
    expect(screenAsksForInput(observation)).toBe(true);
    expect(classify(observation)).toBe('working');
  });
});
