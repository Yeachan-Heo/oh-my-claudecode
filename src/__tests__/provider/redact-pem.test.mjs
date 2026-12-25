// PEM blocks in masked text: a block without its END line masks its own lines only, and a masked text keeps its line count.
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { mask } = require(fileURLToPath(new URL('../../../scripts/provider/lib/redact.cjs', import.meta.url)));

describe('PEM private key blocks are masked without losing the text around them', () => {
  it('a header quoted in prose without an END line masks the header only', () => {
    expect(mask('Use -----BEGIN PRIVATE KEY----- as the marker.\nNext line of prose here.\n')).toBe(
      'Use [REDACTED] as the marker.\nNext line of prose here.\n',
    );
  });

  it('key lines without an END line are masked up to the first line of prose, newlines kept', () => {
    expect(
      mask('-----BEGIN PRIVATE KEY-----\nMIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeK\nafter the key\n'),
    ).toBe('[REDACTED]\n\nafter the key\n');
  });

  it('a truncated key with PEM headers, indented lines or literal \\n separators is masked', () => {
    expect(
      mask('-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0F0E0D0C\n\nMIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeK\nafter the key\n'),
    ).toBe(`[REDACTED]${'\n'.repeat(5)}after the key\n`);
    expect(mask('-----BEGIN PRIVATE KEY-----\n    MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeK\nafter the key\n')).toBe('[REDACTED]\n\nafter the key\n');
    expect(mask('{"key":"-----BEGIN PRIVATE KEY-----\\nMIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeK\\nafter\\n"}')).toBe('{"key":"[REDACTED]\\nafter\\n"}');
  });

  it('a JSON-escaped line break and a quote after the last key line keep the key masked', () => {
    expect(mask('{"k":"-----BEGIN PRIVATE KEY-----\\r\\nMIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeK\\r\\nafter\\r\\n"}')).toBe('{"k":"[REDACTED]\\r\\nafter\\r\\n"}');
    expect(mask('{"k":"-----BEGIN PRIVATE KEY-----\\nMIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeK"}')).toBe('{"k":"[REDACTED]"}');
  });

  it('an END line closes the block, and the masked text keeps its line count', () => {
    const text = '-----BEGIN PRIVATE KEY-----\nAAAA\nBBBB\n-----END PRIVATE KEY-----\nafter\n';
    const masked = mask(text);
    expect(masked).toBe('[REDACTED]\n\n\n\nafter\n');
    expect(masked.split('\n')).toHaveLength(text.split('\n').length);
  });

  it('a PEM header, a line break, 80 000 spaces and an exclamation mark are masked in under one second', () => {
    const started = Date.now();
    const masked = mask(`-----BEGIN PRIVATE KEY-----\n${' '.repeat(80000)}!`);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(masked).toContain('[REDACTED]');
  });

  it('a PEM header between 80 000 spaces on each side is masked in under one second', () => {
    const started = Date.now();
    const masked = mask(`${' '.repeat(80000)}\n-----BEGIN PRIVATE KEY-----${' '.repeat(80000)}\nafter\n`);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(masked).toContain('[REDACTED]');
    expect(masked.endsWith('\nafter\n')).toBe(true);
  });
});
