import { describe, it, expect } from 'vitest';
import {
  createHookDispatcher,
  type HookRegistryEntry,
  type HookHandler,
} from '../index.js';

function entry(partial: Partial<HookRegistryEntry> & { id: string }): HookRegistryEntry {
  return {
    event: 'PostToolUseFailure',
    matcher: '*',
    order: 0,
    entrypoint: 'x.mjs',
    args: [],
    timeoutMs: 1000,
    async: false,
    riskClass: 'advisory',
    failMode: 'fail-open',
    ...partial,
  };
}

describe('hook dispatcher — PostToolUseFailure tool matcher', () => {
  it('runs a tool-scoped PostToolUseFailure hook when tool_name matches', async () => {
    const calls: string[] = [];
    const registry = [entry({ id: 'PostToolUseFailure:Bash:guard', matcher: 'Bash' })];
    const handlers = new Map<string, { handler: HookHandler; dryRun: boolean }>([
      [
        'PostToolUseFailure:Bash:guard',
        {
          handler: () => {
            calls.push('guard');
            return { continue: true };
          },
          dryRun: true,
        },
      ],
    ]);
    const dispatcher = createHookDispatcher(registry, { handlers });
    const result = await dispatcher.dispatch('PostToolUseFailure', { tool_name: 'Bash' });

    expect(calls).toEqual(['guard']);
    expect(result.records.map((r) => r.hookId)).toEqual(['PostToolUseFailure:Bash:guard']);
  });

  it('skips a tool-scoped PostToolUseFailure hook when tool_name differs', async () => {
    const registry = [entry({ id: 'PostToolUseFailure:Bash:guard', matcher: 'Bash' })];
    const dispatcher = createHookDispatcher(registry, { handlers: new Map() });
    const result = await dispatcher.dispatch('PostToolUseFailure', { tool_name: 'Read' });

    expect(result.records).toEqual([]);
  });

  it('still runs a wildcard PostToolUseFailure hook', async () => {
    const registry = [entry({ id: 'PostToolUseFailure:*:any', matcher: '*' })];
    const dispatcher = createHookDispatcher(registry, { handlers: new Map() });
    const result = await dispatcher.dispatch('PostToolUseFailure', { tool_name: 'Edit' });

    expect(result.records.map((r) => r.hookId)).toEqual(['PostToolUseFailure:*:any']);
  });
});
