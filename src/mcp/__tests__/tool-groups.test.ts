import { describe, expect, it } from 'vitest';
import {
  OPT_IN_GROUPS,
  DISABLE_TOOLS_GROUP_MAP as SHARED_GROUP_MAP,
  isToolGroupEnabled,
  parseEnabledGroups,
} from '../../../scripts/lib/tool-groups.mjs';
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
<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
  it('has twenty-one opt-in groups, each a category of the registry', () => {
    // The eleven earlier opt-in groups, plus path, geoip, acp, binary, artifact and sandbox, effect, memory-directives, patch, encoding.
    expect(OPT_IN_GROUPS).toHaveLength(21);
||||||| merged common ancestors
<<<<<<<<< Temporary merge branch 1
  it('has eighteen opt-in groups, each a category of the registry', () => {
    // The eleven earlier opt-in groups, plus path, geoip, acp, binary, artifact and patch, encoding.
    expect(OPT_IN_GROUPS).toHaveLength(18);
||||||||| 60fd103643
  it('has sixteen opt-in groups, each a category of the registry', () => {
    // The eleven earlier opt-in groups, plus path, geoip, acp, binary and artifact.
    expect(OPT_IN_GROUPS).toHaveLength(16);
=========
  it('has seventeen opt-in groups, each a category of the registry', () => {
    // The eleven earlier opt-in groups, plus path, geoip, acp, binary, artifact and memory-directives.
    expect(OPT_IN_GROUPS).toHaveLength(17);
>>>>>>>>> Temporary merge branch 2
=======
  it('has twenty-one opt-in groups, each a category of the registry', () => {
    // The eleven earlier opt-in groups, plus path, geoip, acp, binary, edit, debug, patch, encoding, memory-directives and artifact.
    expect(OPT_IN_GROUPS).toHaveLength(21);
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
    expect(OPT_IN_GROUPS).toContain('path');
    expect(OPT_IN_GROUPS).toContain('geoip');
<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
    expect(OPT_IN_GROUPS).toContain('sandbox');
    expect(OPT_IN_GROUPS).toContain('effect');
||||||| merged common ancestors
<<<<<<<<< Temporary merge branch 1
    expect(OPT_IN_GROUPS).toContain('patch');
    expect(OPT_IN_GROUPS).toContain('encoding');
||||||||| 60fd103643
=========
=======
    expect(OPT_IN_GROUPS).toContain('patch');
    expect(OPT_IN_GROUPS).toContain('encoding');
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
    expect(OPT_IN_GROUPS).toContain('memory-directives');
    expect(OPT_IN_GROUPS).toContain('acp');
    expect(OPT_IN_GROUPS).toContain('binary');
<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
    expect(OPT_IN_GROUPS).toContain('sandbox');
    expect(OPT_IN_GROUPS).toContain('effect');
||||||| merged common ancestors
    expect(OPT_IN_GROUPS).toContain('memory-directives');
=======
    expect(OPT_IN_GROUPS).toContain('edit');
    expect(OPT_IN_GROUPS).toContain('debug');
    expect(OPT_IN_GROUPS).toContain('patch');
    expect(OPT_IN_GROUPS).toContain('encoding');
    expect(OPT_IN_GROUPS).toContain('memory-directives');
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
    for (const group of OPT_IN_GROUPS) {
      expect(Object.values(TOOL_CATEGORIES)).toContain(group);
      expect(SHARED_GROUP_MAP[group], group).toBe(group);
    }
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
