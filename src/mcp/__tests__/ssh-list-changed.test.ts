/**
 * ListTools reads a tool's description on each request when the tool has `describe`. The ssh_exec tool uses it to
 * list the hosts of the registry as they are at the time of the request.
 */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { notifySshHostsChanged, onSshHostsChanged } from '../../lib/ssh-hosts.js';
import { buildListToolsResponse, type ToolDef } from '../tool-registry.js';

describe('ListTools reads describe() on each request', () => {
  it('shows the description that describe() returns at the time of the request', () => {
    let current = 'first';
    const tool = {
      name: 'probe_tool',
      description: 'fixed part',
      describe: () => current,
      schema: z.object({}),
      handler: async () => ({ content: [{ type: 'text' as const, text: '' }] }),
    } as ToolDef;
    expect(buildListToolsResponse('', [tool]).tools[0].description).toBe('first');
    current = 'second';
    expect(buildListToolsResponse('', [tool]).tools[0].description).toBe('second');
  });

  it('falls back to the static description for a tool without describe', () => {
    const tool = {
      name: 'static_tool',
      description: 'static part',
      schema: z.object({}),
      handler: async () => ({ content: [{ type: 'text' as const, text: '' }] }),
    } as ToolDef;
    expect(buildListToolsResponse('', [tool]).tools[0].description).toBe('static part');
  });
});

describe('onSshHostsChanged', () => {
  it('calls each subscribed listener on notify, and no listener after its unsubscribe', () => {
    const kept = vi.fn();
    const removed = vi.fn();
    const unsubscribeKept = onSshHostsChanged(kept);
    const unsubscribeRemoved = onSshHostsChanged(removed);
    notifySshHostsChanged();
    expect(kept).toHaveBeenCalledTimes(1);
    expect(removed).toHaveBeenCalledTimes(1);
    unsubscribeRemoved();
    notifySshHostsChanged();
    expect(kept).toHaveBeenCalledTimes(2);
    expect(removed).toHaveBeenCalledTimes(1);
    unsubscribeKept();
  });

  it('keeps calling the other listeners when one throws, and does not throw to the caller', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const throwing = onSshHostsChanged(() => {
      throw new Error('boom');
    });
    const after = vi.fn();
    const unsubscribeAfter = onSshHostsChanged(after);
    expect(() => notifySshHostsChanged()).not.toThrow();
    expect(after).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledWith('ssh host registry listener failed: boom');
    throwing();
    unsubscribeAfter();
    errors.mockRestore();
  });
});
