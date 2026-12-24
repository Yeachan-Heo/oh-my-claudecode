import { describe, it, expect } from 'vitest';
import {
  buildHookRegistry,
  selectApplicableEntries,
  parseEntrypointCommand,
  type HooksJson,
} from '../index.js';

describe('parseEntrypointCommand: closing quote of a shell-string command', () => {
  it('does not turn the closing double quote into an argument', () => {
    expect(
      parseEntrypointCommand('node "$CLAUDE_PLUGIN_ROOT/scripts/keyword-detector.mjs"'),
    ).toEqual({ entrypoint: 'keyword-detector.mjs', args: [] });
  });

  it('keeps trailing arguments that follow the closing quote', () => {
    expect(
      parseEntrypointCommand(
        'node "$CLAUDE_PLUGIN_ROOT/scripts/subagent-tracker.mjs" start',
      ),
    ).toEqual({ entrypoint: 'subagent-tracker.mjs', args: ['start'] });
  });
});

describe('selectApplicableEntries: hooks.json declaration order across matcher groups', () => {
  const hook = (script: string) => ({
    type: 'command',
    command: `node "$CLAUDE_PLUGIN_ROOT/scripts/${script}"`,
    timeout: 5,
  });

  it('keeps a group contiguous when a later group matches the same input', () => {
    const hooksJson: HooksJson = {
      PreToolUse: [
        { matcher: '*', hooks: [hook('first.mjs'), hook('second.mjs')] },
        { matcher: 'Bash', hooks: [hook('third.mjs')] },
      ],
    };
    const selected = selectApplicableEntries(
      buildHookRegistry(hooksJson),
      'PreToolUse',
      'Bash',
    );
    expect(selected.map((e) => e.entrypoint)).toEqual([
      'first.mjs',
      'second.mjs',
      'third.mjs',
    ]);
  });

  it('runs groups in declared order, not in matcher-name order', () => {
    const hooksJson: HooksJson = {
      PreToolUse: [
        { matcher: 'Bash', hooks: [hook('first.mjs')] },
        { matcher: '*', hooks: [hook('second.mjs')] },
      ],
    };
    const selected = selectApplicableEntries(
      buildHookRegistry(hooksJson),
      'PreToolUse',
      'Bash',
    );
    expect(selected.map((e) => e.entrypoint)).toEqual(['first.mjs', 'second.mjs']);
  });
});
