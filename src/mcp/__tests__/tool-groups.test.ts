import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ON_GROUPS,
  OPT_IN_GROUPS,
  DISABLE_TOOLS_GROUP_MAP as SHARED_GROUP_MAP,
  isToolGroupEnabled,
  parseEnabledGroups,
} from '../../../scripts/lib/tool-groups.mjs';

describe('the default-on document group', () => {
  it('is on with no environment, and off once OMC_DISABLE_TOOLS names it', () => {
    expect(DEFAULT_ON_GROUPS).toEqual(['document']);
    expect(isToolGroupEnabled('document', undefined, undefined)).toBe(true);
    expect(isToolGroupEnabled('document', undefined, 'Document')).toBe(false);
    expect(OPT_IN_GROUPS).not.toContain('document');
  });
});
import { DISABLE_TOOLS_GROUP_MAP, parseDisabledGroups } from '../disable-tools.js';
import { TOOL_CATEGORIES } from '../../constants/index.js';

describe('parseEnabledGroups', () => {
  it('returns the known groups and the unknown names, trimmed and case-insensitive', () => {
    const { groups, unknown } = parseEnabledGroups(' SQLite, nosuchgroup ,mermaid');
    expect([...groups].sort()).toEqual(['mermaid', 'sqlite']);
    expect(unknown).toEqual(['nosuchgroup']);
  });

  it('returns nothing when the value is unset or blank', () => {
    for (const value of [undefined, '', '   ']) {
      const { groups, unknown } = parseEnabledGroups(value);
      expect(groups.size).toBe(0);
      expect(unknown).toEqual([]);
    }
  });

  it('treats a built-in group that is not opt-in as unknown', () => {
    expect(parseEnabledGroups('lsp').groups.size).toBe(0);
    expect(parseEnabledGroups('lsp').unknown).toEqual(['lsp']);
  });
});

describe('isToolGroupEnabled', () => {
  it('is on when the group is listed in the enable value', () => {
    expect(isToolGroupEnabled('sqlite', 'sqlite,mermaid')).toBe(true);
  });

  it('is off when the group is not listed, and when the enable value is unset', () => {
    expect(isToolGroupEnabled('sqlite', 'mermaid')).toBe(false);
    expect(isToolGroupEnabled('sqlite', undefined, undefined)).toBe(false);
  });

  it('lets the disable value win over the enable value', () => {
    expect(isToolGroupEnabled('sqlite', 'sqlite', 'sqlite')).toBe(false);
    expect(isToolGroupEnabled('sqlite', 'sqlite', 'lsp,sqlite')).toBe(false);
  });
});

describe('group names', () => {
  it('has fifty opt-in groups, each a category of the registry', () => {
    // The eleven earlier opt-in groups, plus path, geoip, acp, binary, artifact, sandbox, effect, custom, document, remote,
    // memory-directives, patch, encoding, ssh-files, gitlab, x, edit, debug, review, secrets, info, testreport, web, media, meetings, tts, code, jq,
    // mem, sandbox-run, offload, vision, music, github-write, homeassistant, channels, voice, a2a.
    expect(OPT_IN_GROUPS).toHaveLength(49);
    expect(OPT_IN_GROUPS).toContain('path');
    expect(OPT_IN_GROUPS).toContain('geoip');
    expect(OPT_IN_GROUPS).toContain('tts');
    expect(OPT_IN_GROUPS).toContain('media');
    expect(OPT_IN_GROUPS).toContain('compress');
    expect(OPT_IN_GROUPS).toContain('sandbox');
    expect(OPT_IN_GROUPS).toContain('effect');
    expect(OPT_IN_GROUPS).toContain('artifact');
    expect(OPT_IN_GROUPS).toContain('custom');
    expect(OPT_IN_GROUPS).toContain('remote');
    expect(OPT_IN_GROUPS).toContain('memory-directives');
    expect(OPT_IN_GROUPS).toContain('info');
    expect(OPT_IN_GROUPS).toContain('patch');
    expect(OPT_IN_GROUPS).toContain('encoding');
    expect(OPT_IN_GROUPS).toContain('memory-directives');
    expect(OPT_IN_GROUPS).toContain('ssh-files');
    expect(OPT_IN_GROUPS).toContain('gitlab');
    expect(OPT_IN_GROUPS).toContain('x');
    expect(OPT_IN_GROUPS).toContain('code');
    expect(OPT_IN_GROUPS).toContain('review');
    expect(OPT_IN_GROUPS).toContain('secrets');
    expect(OPT_IN_GROUPS).toContain('a2a');
    expect(OPT_IN_GROUPS).toContain('testreport');
    expect(OPT_IN_GROUPS).toContain('web');
    expect(OPT_IN_GROUPS).toContain('jq');
    expect(OPT_IN_GROUPS).toContain('acp');
    expect(OPT_IN_GROUPS).toContain('binary');
    expect(OPT_IN_GROUPS).toContain('edit');
    expect(OPT_IN_GROUPS).toContain('debug');
    expect(OPT_IN_GROUPS).toContain('custom');
    expect(OPT_IN_GROUPS).toContain('remote');
    expect(OPT_IN_GROUPS).toContain('meetings');
    expect(OPT_IN_GROUPS).toContain('mem');
    expect(OPT_IN_GROUPS).toContain('sandbox-run');
    expect(OPT_IN_GROUPS).toContain('homeassistant');
    expect(OPT_IN_GROUPS).toContain('channels');
    expect(OPT_IN_GROUPS).toContain('voice');
    expect(OPT_IN_GROUPS).toContain('offload');
    expect(OPT_IN_GROUPS).toContain('vision');
    for (const group of OPT_IN_GROUPS) {
      expect(Object.values(TOOL_CATEGORIES)).toContain(group);
      expect(SHARED_GROUP_MAP[group], group).toBe(group);
    }
  });

  it('names every tool category in the disable map, so OMC_DISABLE_TOOLS can hide each one', () => {
    const names = Object.values(SHARED_GROUP_MAP);
    for (const category of Object.values(TOOL_CATEGORIES)) expect(names, category).toContain(category);
  });

  it('lets OMC_DISABLE_TOOLS hide every opt-in group', () => {
    for (const group of OPT_IN_GROUPS) {
      expect([...parseDisabledGroups(group)], group).toEqual([group]);
    }
  });

  it('keeps the disable map of the registry equal to the shared map', () => {
    expect(DISABLE_TOOLS_GROUP_MAP).toEqual(SHARED_GROUP_MAP);
  });
});
