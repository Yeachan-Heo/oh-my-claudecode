import { describe, expect, it } from 'vitest';
import { isGlobalAddress } from '../public-address.js';

describe('isGlobalAddress', () => {
  it.each([
    ['8.8.8.8', true],
    ['1.1.1.1', true],
    ['2001:4860:4860::8888', true],
    ['10.0.0.5', false],
    ['127.0.0.1', false],
    ['169.254.10.1', false],
    ['172.16.0.1', false],
    ['192.168.1.1', false],
    ['100.64.0.1', false],
    ['224.0.0.1', false],
    ['::1', false],
    ['::ffff:8.8.8.8', false],
    ['fc00::1', false],
    ['fe80::1', false],
    ['2001:db8::1', false],
    ['not-an-address', false],
  ])('%s is global: %s', (address, expected) => {
    expect(isGlobalAddress(address)).toBe(expected);
  });
});
