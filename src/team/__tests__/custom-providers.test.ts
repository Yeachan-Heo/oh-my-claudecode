import { describe, it, expect } from 'vitest';
import { validateCustomProviders } from '../custom-providers.js';

const mycli = { binary: 'mycli', launchArgs: ['--yes'], modelFlag: '--model' };

describe('team.customProviders validation', () => {
  it('accepts a well-formed provider entry and returns it by name', () => {
    expect(validateCustomProviders({ mycli })).toEqual({ mycli });
  });

  it('returns an empty registry when the section is absent', () => {
    expect(validateCustomProviders(undefined)).toEqual({});
  });

  it('rejects a provider name that collides with a built-in provider', () => {
    expect(() => validateCustomProviders({ codex: { binary: 'mycli' } }))
      .toThrow('team.customProviders.codex: collides with built-in provider');
  });

  it('rejects a provider name outside the allowed pattern', () => {
    expect(() => validateCustomProviders({ 'My_CLI': { binary: 'mycli' } }))
      .toThrow(/team\.customProviders\.My_CLI: name must match/);
    expect(() => validateCustomProviders({ [`a${'b'.repeat(31)}`]: { binary: 'mycli' } }))
      .toThrow(/name must match/);
  });

  it('requires the binary to be a bare executable name', () => {
    expect(() => validateCustomProviders({ mycli: {} }))
      .toThrow(/team\.customProviders\.mycli\.binary/);
    expect(() => validateCustomProviders({ mycli: { binary: '/tmp/x/mycli' } }))
      .toThrow(/team\.customProviders\.mycli\.binary/);
  });

  it('names the field of an unknown key', () => {
    expect(() => validateCustomProviders({ mycli: { binary: 'mycli', command: 'x' } }))
      .toThrow(/team\.customProviders\.mycli\.command: field is not allowed/);
  });

  it('rejects launch arguments that are not strings', () => {
    expect(() => validateCustomProviders({ mycli: { binary: 'mycli', launchArgs: ['--yes', 3] } }))
      .toThrow(/team\.customProviders\.mycli\.launchArgs/);
  });

  it('rejects a flag that is not a dashed option', () => {
    expect(() => validateCustomProviders({ mycli: { binary: 'mycli', modelFlag: 'model' } }))
      .toThrow(/team\.customProviders\.mycli\.modelFlag/);
    expect(() => validateCustomProviders({ mycli: { binary: 'mycli', effortFlag: '--effort level' } }))
      .toThrow(/team\.customProviders\.mycli\.effortFlag/);
  });

  it('accepts only the two output formats', () => {
    expect(() => validateCustomProviders({ mycli: { binary: 'mycli', outputFormat: 'json' } }))
      .toThrow(/team\.customProviders\.mycli\.outputFormat/);
    expect(validateCustomProviders({ mycli: { binary: 'mycli', outputFormat: 'jsonl-last-message' } }))
      .toEqual({ mycli: { binary: 'mycli', outputFormat: 'jsonl-last-message' } });
  });

  it('rejects a section that is not an object', () => {
    expect(() => validateCustomProviders(['mycli']))
      .toThrow('[OMC] team.customProviders: must be an object');
  });
});
