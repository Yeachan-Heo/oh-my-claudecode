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
    ['0.0.0.1', false],
    ['192.0.0.8', false],
    ['192.0.2.1', false],
    ['192.88.99.1', false],
    ['198.18.0.1', false],
    ['198.51.100.1', false],
    ['203.0.113.1', false],
    ['240.0.0.1', false],
    ['255.255.255.255', false],
    ['198.20.0.1', true],
    ['100.128.0.1', true],
    ['::', false],
    ['::ffff:0:0:1', false],
    ['64:ff9b::808:808', false],
    ['64:ff9b:1::a00:5', false],
    ['2002:808:808::1', false],
    ['2001::1', false],
    ['100::1', false],
    ['3fff::1', false],
    ['fec0::1', false],
    ['2606:4700:4700::1111', true],
  ])('%s is global: %s', (address, expected) => {
    expect(isGlobalAddress(address)).toBe(expected);
  });
});
