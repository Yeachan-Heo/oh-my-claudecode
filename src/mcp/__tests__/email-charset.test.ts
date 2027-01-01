import { describe, expect, it } from 'vitest';
import { bodyTextOf, headerValue, parseRawMessage } from '../sources/email-message.js';

/**
 * A raw mail as himalaya prints it when read as latin1: the header lines and the body bytes, one char per byte.
 * Headers are given as text; the body is given as bytes.
 */
function rawMail(headers: string[], body: Buffer): string {
  const head = Buffer.from(`${headers.join('\r\n')}\r\n\r\n`, 'utf8');
  return Buffer.concat([head, body]).toString('latin1');
}

describe('email charset of a raw mail', () => {
  it('decodes an ISO-8859-2 body sent as 8bit', () => {
    // "Zażółć gęślą" in ISO-8859-2: ż 0xBF, ó 0xF3, ł 0xB3, ć 0xE6, ę 0xEA, ś 0xB6, ą 0xB1.
    const body = Buffer.from([0x5a, 0x61, 0xbf, 0xf3, 0xb3, 0xe6, 0x20, 0x67, 0xea, 0xb6, 0x6c, 0xb1]);
    const message = parseRawMessage(
      rawMail(
        ['From: szef@firma.pl', 'Content-Type: text/plain; charset=iso-8859-2', 'Content-Transfer-Encoding: 8bit'],
        body,
      ),
    );
    expect(bodyTextOf(message)).toBe('Zażółć gęślą');
  });

  it('decodes a UTF-8 body sent as 8bit', () => {
    const body = Buffer.from('Zażółć gęślą', 'utf8');
    const message = parseRawMessage(
      rawMail(['From: szef@firma.pl', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit'], body),
    );
    expect(bodyTextOf(message)).toBe('Zażółć gęślą');
  });

  it('reads a raw UTF-8 header value as UTF-8', () => {
    const body = Buffer.from('treść', 'utf8');
    const message = parseRawMessage(rawMail(['From: szef@firma.pl', 'Subject: Zażółć gęślą'], body));
    expect(headerValue(message.headers, 'subject')).toBe('Zażółć gęślą');
  });

  it('keeps a UTF-8 header value whose last character ends in byte 0xA0', () => {
    // 'à' is C3 A0 and 'Р' (Cyrillic) is D0 A0: the trailing 0xA0 is a no-break space in latin1.
    const message = parseRawMessage(
      rawMail(['From: szef@firma.pl', 'Subject: voilà', 'X-Cyr: Р'], Buffer.from('treść', 'utf8')),
    );
    expect(headerValue(message.headers, 'subject')).toBe('voilà');
    expect(headerValue(message.headers, 'x-cyr')).toBe('Р');
  });

  it('keeps a folded UTF-8 header value whose continuation line ends in byte 0xA0', () => {
    const message = parseRawMessage(
      rawMail(['From: szef@firma.pl', 'Subject: Test', ' voilà', '\tРазговор Р'], Buffer.from('treść', 'utf8')),
    );
    expect(headerValue(message.headers, 'subject')).toBe('Test voilà Разговор Р');
  });
});
