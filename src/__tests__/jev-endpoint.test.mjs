/**
 * The literal loopback address of the Jev key rule: 127.0.0.1 or [::1] over http or https. The shared module
 * (scripts/lib/jev-endpoint.mjs) and its mirror in the compaction module must give the same answer for the same
 * endpoints, so the table runs against both.
 */

import { describe, expect, it } from 'vitest';

import { isLoopbackJevEndpoint } from '../../scripts/lib/jev-endpoint.mjs';
import { isLoopbackJevEndpoint as mirror } from '../../hooks/jev-compaction.mjs';

const LOOPBACK = [
  'http://127.0.0.1:9/v1/systemone',
  'https://127.0.0.1/v1',
  'http://[::1]:80/',
  'http://[0:0:0:0:0:0:0:1]/', // the URL parser writes it as [::1]
  'http://0x7f.1/', // and this IPv4 spelling as 127.0.0.1
  'http://127.1/',
  'HTTP://127.0.0.1:9/v1/systemone', // the parser lower-cases the scheme
  'http://127.0.0.1./v1', // a trailing dot leaves the IPv4 address as it is
  'http://u@127.0.0.1/v1', // the host is 127.0.0.1; fetch refuses a URL with credentials, so nothing is sent
  ' http://127.0.0.1:9/v1 ', // the parser strips leading and trailing spaces
];

const NOT_LOOPBACK = [
  'http://localhost:9/v1', // a remote address for the key rule
  'http://127.0.0.2/', // loopback in general, but not the literal address the rule names
  'http://0.0.0.0/',
  'http://[::ffff:127.0.0.1]/', // IPv4-mapped: the URL parser writes it as [::ffff:7f00:1]
  'http://127.0.0.1@evil.example/', // the host is evil.example
  'http://127.0.0.1.evil.example/',
  'ftp://127.0.0.1/',
  'https://api.typesafe.ai/v1/systemone',
  'http://evil.example\\@127.0.0.1/', // a backslash ends the host in a special scheme: the host is evil.example
  'http://127.0.0.1:99999/v1', // a port above 65535 is a parse failure
  'http://127.0.0.1 /v1', // a space inside the host is a parse failure
  'not a url',
  '',
];

describe('literal loopback endpoints of the Jev key rule', () => {
  it.each(LOOPBACK)('takes %s as a literal loopback address, in the module and in its mirror', (endpoint) => {
    expect(isLoopbackJevEndpoint(endpoint)).toBe(true);
    expect(mirror(endpoint)).toBe(true);
  });

  it.each(NOT_LOOPBACK)('takes %s as not loopback, in the module and in its mirror', (endpoint) => {
    expect(isLoopbackJevEndpoint(endpoint)).toBe(false);
    expect(mirror(endpoint)).toBe(false);
  });

  it('takes a missing or null endpoint as not loopback', () => {
    for (const endpoint of [undefined, null]) {
      expect(isLoopbackJevEndpoint(endpoint)).toBe(false);
      expect(mirror(endpoint)).toBe(false);
    }
  });
});
