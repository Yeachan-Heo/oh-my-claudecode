import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopToolsEnabled } from '../index.js';

const SAVED = process.env.OMC_DESKTOP;

afterEach(() => {
  if (SAVED === undefined) delete process.env.OMC_DESKTOP;
  else process.env.OMC_DESKTOP = SAVED;
  vi.resetModules();
});

describe('OMC_DESKTOP switch', () => {
  it('is on only for the value 1', () => {
    expect(desktopToolsEnabled({})).toBe(false);
    expect(desktopToolsEnabled({ OMC_DESKTOP: '0' })).toBe(false);
    expect(desktopToolsEnabled({ OMC_DESKTOP: 'true' })).toBe(false);
    expect(desktopToolsEnabled({ OMC_DESKTOP: '1' })).toBe(true);
  });

  it('keeps the desktop tools out of the standalone registry by default, and in it with the switch', async () => {
    const registry = await import('../../../mcp/tool-registry.js');
    const names = (env: Record<string, string>) => registry.buildAllTools(env).map((tool) => tool.name);
    const switchedOff: Array<Record<string, string>> = [{}, { OMC_DESKTOP: '0' }, { OMC_DESKTOP: 'true' }];
    for (const env of switchedOff) {
      expect(names(env).filter((name) => name.startsWith('desktop_'))).toEqual([]);
    }
    const on = registry.buildAllTools({ OMC_DESKTOP: '1' });
    expect(on.filter((tool) => tool.name.startsWith('desktop_')).map((tool) => [tool.name, tool.category])).toEqual([
      ['desktop_observe', 'desktop'],
      ['desktop_act', 'desktop'],
    ]);
  });

  it('leaves the desktop tools out of the in-process names when includeDesktop is false', async () => {
    process.env.OMC_DESKTOP = '1';
    vi.resetModules();
    const server = await import('../../../mcp/omc-tools-server.js');
    expect(server.omcToolNames).toEqual(expect.arrayContaining(['mcp__t__desktop_observe', 'mcp__t__desktop_act']));
    expect(server.getOmcToolNames({ includeDesktop: false })).not.toContain('mcp__t__desktop_act');
    expect(server.getOmcToolNames({ includeDesktop: false })).not.toContain('mcp__t__desktop_observe');
    expect(server.getOmcToolNames()).toContain('mcp__t__desktop_act');
  });

  it('does not pre-approve the desktop tools in an SDK session, even with OMC_DESKTOP=1', async () => {
    process.env.OMC_DESKTOP = '1';
    vi.resetModules();
    const { createOmcSession } = await import('../../../index.js');
    const session = createOmcSession({ skipConfigLoad: true, skipContextInjection: true });
    const allowed = session.queryOptions.options.allowedTools;
    // The session does list the other OMC tools, so the list was built; the desktop tools are missing from it.
    expect(allowed.some((name) => name.startsWith('mcp__t__lsp_'))).toBe(true);
    expect(allowed).not.toContain('mcp__t__desktop_act');
    expect(allowed).not.toContain('mcp__t__desktop_observe');
  });
});
