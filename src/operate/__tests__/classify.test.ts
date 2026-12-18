import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { analyzePaneContent } from '../../features/rate-limit-wait/tmux-detector.js';
import { classifyPane, observePane } from '../../team/pane-readiness.js';
import { PANE_CLASSES, QUIET_AFTER_MS, classify, type PaneObservation } from '../classify.js';

const CORPUS = join(fileURLToPath(new URL('.', import.meta.url)), 'fixtures', 'pane-frames');

interface CorpusEntry {
  file: string;
  class: string;
  source: 'recorded' | 'migrated' | 'synthetic';
  origin: string;
  alive: boolean;
  pane_unchanged_ms: number;
  transcript_unchanged_ms: number | null;
  last_entry: 'assistant_text' | 'other' | 'none';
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
  it('has one frame for each of the 8 classes', () => {
    expect(manifest.map((entry) => entry.class).sort()).toEqual([...PANE_CLASSES].sort());
  });

  it.each(manifest.map((entry) => [entry.file, entry] as const))('classifies %s as its recorded class', (_file, entry) => {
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
});
