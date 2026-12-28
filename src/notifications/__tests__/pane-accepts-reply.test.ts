import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
import type { CliAgentType } from '../../team/model-contract.js';
import { paneAcceptsReply } from '../../team/pane-readiness.js';

// The agent's input field as Claude Code draws it: the prompt sits between two horizontal rules.
const RULE = '─'.repeat(40);
const framed = (conversation: string) => `${conversation}\n${RULE}\n❯ \n${RULE}\n`;

const ASK_USER_QUESTION = readFileSync(
  new URL('../../operate/__tests__/fixtures/pane-frames/ask-user-question.txt', import.meta.url),
  'utf8',
);

interface PaneFrame {
  file: string;
  provider: CliAgentType;
  state: string;
}
const FRAMES = new URL('../../team/__tests__/fixtures/pane-frames/', import.meta.url);
const frames = JSON.parse(readFileSync(new URL('manifest.json', FRAMES), 'utf8')) as PaneFrame[];
const frameText = (frame: PaneFrame) => readFileSync(new URL(frame.file, FRAMES), 'utf8');

describe('paneAcceptsReply', () => {
  it('accepts a reply at an idle agent input field', () => {
    expect(paneAcceptsReply(framed('Done.'), false)).toBe(true);
  });

  it('accepts a reply at an input field drawn inside a box', () => {
    expect(paneAcceptsReply('╭────────────╮\n│ ❯          │\n╰────────────╯\n', false)).toBe(true);
  });

  it('accepts a reply at the bare input glyph of Codex and Cursor', () => {
    expect(paneAcceptsReply('Ask Codex to do anything\n  › \n', false, 'codex')).toBe(true);
    expect(paneAcceptsReply('→ ready\n', false, 'cursor')).toBe(true);
  });

  it('accepts a framed input field under a tall status HUD', () => {
    const hud = Array.from({ length: 12 }, (_, i) => `hud ${i}`).join('\n');
    expect(paneAcceptsReply(`${RULE}\n❯ \n${RULE}\n${hud}\n`, false)).toBe(true);
  });

  it('accepts the Cursor input glyph without a provider', () => {
    expect(paneAcceptsReply('→ ready\n', false)).toBe(true);
  });

  it('refuses a choice dialog unless the reply answers an ask-user-question dialog', () => {
    const dialog = 'Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel';
    expect(paneAcceptsReply(dialog, false)).toBe(false);
    expect(paneAcceptsReply(dialog, true)).toBe(false);
  });

  it('accepts the ask-user-question dialog only when the reply answers it', () => {
    expect(paneAcceptsReply(ASK_USER_QUESTION, false)).toBe(false);
    expect(paneAcceptsReply(ASK_USER_QUESTION, true)).toBe(true);
  });

  it('does not count the word loading in conversation text', () => {
    expect(paneAcceptsReply(framed('Fixed the loading spinner'), false)).toBe(true);
  });

  it('refuses a pane whose status line is still loading', () => {
    expect(paneAcceptsReply(framed('✻ Loading…'), false)).toBe(false);
  });

  it('refuses a choice dialog drawn in a frame without a footer', () => {
    const dialog = "│ ❯ 1. Yes │\n│   2. Yes, and don't ask again │\n│   3. No, and tell Claude what to do (esc) │";
    expect(paneAcceptsReply(dialog, false)).toBe(false);
  });

  it('refuses a Codex choice dialog without a footer', () => {
    expect(paneAcceptsReply('Update available\n› 1. Update now\n  2. Skip\nPress enter to continue', false, 'codex')).toBe(false);
  });

  it('accepts every recorded idle pane frame', () => {
    const idle = frames.filter((frame) => frame.state.startsWith('idle'));
    expect(idle.length).toBeGreaterThan(0);
    for (const frame of idle) {
      expect(paneAcceptsReply(frameText(frame), false, frame.provider), frame.file).toBe(true);
    }
  });

  it('refuses every recorded trust dialog frame', () => {
    const trust = frames.filter((frame) => frame.state.startsWith('trust') && !frame.state.endsWith('-answered'));
    expect(trust.length).toBeGreaterThan(0);
    for (const frame of trust) {
      expect(paneAcceptsReply(frameText(frame), false, frame.provider), frame.file).toBe(false);
    }
  });
});
