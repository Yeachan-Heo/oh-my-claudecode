import { describe, expect, it } from 'vitest';
import { parseSnapshot } from '../atspi-backend.js';
import { DesktopError } from '../types.js';

const root = { owner: ':1.1', path: '/window' };
const save = {
  identity: { owner: ':1.1', path: '/n1' },
  parent: { owner: ':1.1', path: '/window' },
  role: 'push button',
  name: 'Save',
  actions: ['click'],
  states: ['showing'],
};

describe('parseSnapshot', () => {
  it('keeps a well-formed dump as it is, with the text only when the helper sent one', () => {
    const parsed = parseSnapshot({ root, complete: true, nodes: [save, { ...save, text: 'abc' }] });
    expect(parsed.root).toEqual(root);
    expect(parsed.complete).toBe(true);
    expect(parsed.nodes[0]).not.toHaveProperty('text');
    expect(parsed.nodes[1]).toMatchObject({ text: 'abc' });
  });

  it('refuses a dump whose node lacks an identity, with backend_unavailable', () => {
    const broken = { ...save, identity: { owner: ':1.1' } };
    expect(() => parseSnapshot({ root, complete: true, nodes: [broken] })).toThrow(DesktopError);
    try {
      parseSnapshot({ root, complete: true, nodes: [broken] });
    } catch (error) {
      expect((error as DesktopError).code).toBe('backend_unavailable');
    }
  });

  it('refuses a dump without a root identity', () => {
    expect(() => parseSnapshot({ complete: true, nodes: [] })).toThrow(DesktopError);
  });
});
