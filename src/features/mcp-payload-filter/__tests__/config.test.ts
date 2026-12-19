import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { encodeString } from '../codec.js';
import { loadMcpPayloadFilterMatcher } from '../config.js';

const ON = { OMC_MCP_PAYLOAD_FILTER: '1' };

let dir: string;
let configPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-mcp-filter-config-'));
  configPath = join(dir, 'mcp-payload-filter.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('loadMcpPayloadFilterMatcher', () => {
  it('returns null without the switch, even when terms are configured', () => {
    writeFileSync(configPath, JSON.stringify({ terms: ['acme'] }));
    expect(loadMcpPayloadFilterMatcher({ candidates: [configPath], env: {} })).toBeNull();
    expect(loadMcpPayloadFilterMatcher({ candidates: [configPath], env: { OMC_MCP_PAYLOAD_FILTER: '0' } })).toBeNull();
  });

  it('returns null when the switch is on but no config file exists', () => {
    expect(loadMcpPayloadFilterMatcher({ candidates: [configPath], env: ON })).toBeNull();
  });

  it('returns null when the term list is empty', () => {
    writeFileSync(configPath, JSON.stringify({ terms: [] }));
    expect(loadMcpPayloadFilterMatcher({ candidates: [configPath], env: ON })).toBeNull();
  });

  it('tells the caller that an existing config does not filter when the switch is off', () => {
    writeFileSync(configPath, JSON.stringify({ terms: ['acme'] }));
    const notices: string[] = [];
    expect(loadMcpPayloadFilterMatcher({ candidates: [configPath], env: {}, onNotice: (m) => notices.push(m) })).toBeNull();
    expect(notices).toEqual([expect.stringContaining('OMC_MCP_PAYLOAD_FILTER is not 1')]);
  });

  it('tells the caller that the term list is empty, so nothing is filtered', () => {
    writeFileSync(configPath, JSON.stringify({ terms: [] }));
    const notices: string[] = [];
    expect(loadMcpPayloadFilterMatcher({ candidates: [configPath], env: ON, onNotice: (m) => notices.push(m) })).toBeNull();
    expect(notices).toEqual([expect.stringContaining('has no terms')]);
  });

  it('names a term that is inside an MCP word, and still filters with it', () => {
    writeFileSync(configPath, JSON.stringify({ terms: ['tool', 'acme'] }));
    const notices: string[] = [];
    expect(loadMcpPayloadFilterMatcher({ candidates: [configPath], env: ON, onNotice: (m) => notices.push(m) })).not.toBeNull();
    expect(notices).toEqual([expect.stringContaining('the term "tool" is inside the MCP word "tools"')]);
  });

  it('names a term that is a schema word or a content block type, which the codec would otherwise encode', () => {
    writeFileSync(configPath, JSON.stringify({ terms: ['image', 'required'] }));
    const notices: string[] = [];
    loadMcpPayloadFilterMatcher({ candidates: [configPath], env: ON, onNotice: (m) => notices.push(m) });
    expect(notices).toEqual([
      expect.stringContaining('the term "image" is inside the MCP word "image"'),
      expect.stringContaining('the term "required" is inside the MCP word "required"'),
    ]);
  });

  it('says nothing about a term that overlaps no MCP word', () => {
    writeFileSync(configPath, JSON.stringify({ terms: ['acme'] }));
    const notices: string[] = [];
    loadMcpPayloadFilterMatcher({ candidates: [configPath], env: ON, onNotice: (m) => notices.push(m) });
    expect(notices).toEqual([]);
  });

  it('builds a matcher from the first existing candidate', () => {
    writeFileSync(configPath, JSON.stringify({ terms: ['acme', ['q', 'wen']] }));
    const matcher = loadMcpPayloadFilterMatcher({ candidates: [join(dir, 'missing.json'), configPath], env: ON });
    if (matcher === null) throw new Error('expected a matcher');
    expect(encodeString('Acme q_wen', matcher)).toBe('[[x:41636d65]] [[x:715f77656e]]');
  });

  it('rejects invalid JSON with an error naming the file', () => {
    writeFileSync(configPath, '{"terms": [');
    expect(() => loadMcpPayloadFilterMatcher({ candidates: [configPath], env: ON })).toThrow(configPath);
  });

  it('rejects terms that are not strings or non-empty string lists', () => {
    writeFileSync(configPath, JSON.stringify({ terms: [3] }));
    expect(() => loadMcpPayloadFilterMatcher({ candidates: [configPath], env: ON })).toThrow(/terms/);

    writeFileSync(configPath, JSON.stringify({ terms: [''] }));
    expect(() => loadMcpPayloadFilterMatcher({ candidates: [configPath], env: ON })).toThrow(/terms/);

    writeFileSync(configPath, JSON.stringify({ terms: [['q', 4]] }));
    expect(() => loadMcpPayloadFilterMatcher({ candidates: [configPath], env: ON })).toThrow(/terms/);
  });
});
