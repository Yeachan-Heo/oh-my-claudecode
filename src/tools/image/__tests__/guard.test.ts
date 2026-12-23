/**
 * Text that comes back from an image provider: masked, cut to 4096 characters and framed as untrusted data.
 */
import { describe, expect, it } from 'vitest';
import { cutHead, cutProviderText, frameProviderText, redactProviderText } from '../guard.js';
import { providerErrorMessage } from '../http.js';

const KEY = 'img-test-key-0123456789abcdef';

describe('cutProviderText', () => {
  it('keeps text of 4096 characters or fewer unchanged', () => {
    const text = 'a'.repeat(4096);
    expect(cutProviderText(text)).toBe(text);
  });

  it('cuts a longer text to 4096 characters and keeps its head and tail', () => {
    const text = `HEAD${'m'.repeat(4990)}TAIL`;
    const cut = cutProviderText(text);
    expect(cut.length).toBe(4096);
    expect(cut.startsWith('HEAD')).toBe(true);
    expect(cut.endsWith('TAIL')).toBe(true);
    expect(cut).toContain('…');
  });
});

describe('cut of provider text does not split a surrogate pair', () => {
  it('cuts the head before a pair that starts at the cut', () => {
    const text = `${'a'.repeat(2046)}\u{1F600}${'b'.repeat(3000)}`;
    expect(cutHead(text, 2047)).toBe('a'.repeat(2046));
  });

  it('starts the tail after a pair that the cut would split', () => {
    const cut = cutProviderText(`${'\u{1F600}'.repeat(3000)}x`);
    expect(Buffer.from(cut, 'utf8').toString('utf8')).toBe(cut);
    expect(cut.endsWith('x')).toBe(true);
  });

  it('keeps a provider error excerpt of 300 characters without a lone surrogate', () => {
    const excerpt = providerErrorMessage(JSON.stringify({ message: `${'a'.repeat(299)}\u{1F600}bbb` }), KEY);
    expect(excerpt).toBe('a'.repeat(299));
  });
});

describe('redactProviderText', () => {
  it('removes ANSI sequences and control characters, and keeps the line feed and the tab', () => {
    const text = '\u001b]52;c;aGk=\u0007ignore\u0000\u007f text\n\tend\u001b[31m!';
    expect(redactProviderText(text, undefined)).toBe('ignore text\n\tend!');
  });

  it('masks the literal key before the key shapes, so the tail of a key with a dot is not left', () => {
    const gatewayKey = 'sk-abcdefgh12.s3cretTail';
    const redacted = redactProviderText(`bad key ${gatewayKey} rejected`, gatewayKey);
    expect(redacted).not.toContain('s3cretTail');
    expect(redacted).toContain('[redacted]');
  });
});

describe('frameProviderText', () => {
  it('frames the text as untrusted CLI output of the tool', () => {
    const framed = frameProviderText('a red fox', KEY, 'openai');
    expect(framed).toContain('--- UNTRUSTED CLI RESPONSE (generate_image:openai) ---');
    expect(framed).toContain('a red fox');
    expect(framed).toContain('--- END UNTRUSTED CLI RESPONSE ---');
  });

  it('masks the configured key and key shapes before it frames the text', () => {
    const framed = frameProviderText(`echo ${KEY} and sk-proj-abcdef0123456789`, KEY, 'openai');
    expect(framed).not.toContain(KEY);
    expect(framed).not.toContain('sk-proj-abcdef0123456789');
  });

  it('cuts a 5000 character provider text to 4096 characters inside the frame', () => {
    const framed = frameProviderText('x'.repeat(5000), KEY, 'gemini');
    const body = framed.split('\n')[2];
    expect(body.length).toBe(4096);
  });
});
