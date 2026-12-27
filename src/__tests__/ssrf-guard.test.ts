import { describe, it, expect, vi } from 'vitest';
import { lookup } from 'node:dns/promises';
import {
  isBlockedAddress,
  validateUrlForSSRF,
  validateAnthropicBaseUrl,
  validateServiceUrl,
  validatePublicHttpUrl,
} from '../utils/ssrf-guard.js';

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }));

describe('SSRF Guard', () => {
  describe('validateUrlForSSRF', () => {
    describe('blocks private/internal IPs', () => {
      it('blocks localhost', () => {
        expect(validateUrlForSSRF('http://localhost/api')).toEqual({
          allowed: false,
          reason: "Hostname 'localhost' resolves to a blocked internal/private address",
        });
      });

      it('blocks 127.0.0.1', () => {
        expect(validateUrlForSSRF('http://127.0.0.1/api')).toEqual({
          allowed: false,
          reason: "Hostname '127.0.0.1' resolves to a blocked internal/private address",
        });
      });

      it('blocks 10.x.x.x', () => {
        expect(validateUrlForSSRF('http://10.0.0.1/api').allowed).toBe(false);
        expect(validateUrlForSSRF('http://10.255.255.255/api').allowed).toBe(false);
      });

      it('blocks 172.16-31.x.x', () => {
        expect(validateUrlForSSRF('http://172.16.0.1/api').allowed).toBe(false);
        expect(validateUrlForSSRF('http://172.31.255.255/api').allowed).toBe(false);
        expect(validateUrlForSSRF('http://172.15.0.1/api').allowed).toBe(true);
        expect(validateUrlForSSRF('http://172.32.0.1/api').allowed).toBe(true);
      });

      it('blocks 192.168.x.x', () => {
        expect(validateUrlForSSRF('http://192.168.0.1/api').allowed).toBe(false);
        expect(validateUrlForSSRF('http://192.168.255.255/api').allowed).toBe(false);
      });

      it('blocks 169.254.x.x (link-local)', () => {
        expect(validateUrlForSSRF('http://169.254.0.1/api').allowed).toBe(false);
      });

      it('blocks IPv6 loopback', () => {
        expect(validateUrlForSSRF('http://[::1]/api').allowed).toBe(false);
      });

      it('blocks IPv6 link-local', () => {
        expect(validateUrlForSSRF('http://[fe80::1]/api').allowed).toBe(false);
      });
    });

    describe('blocks dangerous protocols', () => {
      it('blocks file://', () => {
        expect(validateUrlForSSRF('file:///etc/passwd').allowed).toBe(false);
      });

      it('blocks ftp://', () => {
        expect(validateUrlForSSRF('ftp://example.com/file').allowed).toBe(false);
      });

      it('blocks gopher://', () => {
        expect(validateUrlForSSRF('gopher://example.com').allowed).toBe(false);
      });
    });

    describe('blocks credentials in URL', () => {
      it('blocks user:pass@host', () => {
        expect(validateUrlForSSRF('https://user:pass@example.com').allowed).toBe(false);
      });
    });

    describe('blocks cloud metadata endpoints', () => {
      it('blocks AWS metadata', () => {
        expect(validateUrlForSSRF('http://169.254.169.254/latest/meta-data/').allowed).toBe(false);
      });

      it('blocks GCP computeMetadata paths regardless of case', () => {
        expect(validateUrlForSSRF('http://metadata.google.internal/computeMetadata/v1/').allowed).toBe(false);
        expect(validateUrlForSSRF('https://proxy.example.com/computeMetadata/v1/instance').allowed).toBe(false);
        expect(validateUrlForSSRF('https://proxy.example.com/computemetadata/v1/instance').allowed).toBe(false);
      });
    });

    describe('blocks encoded IP bypass forms', () => {
      it('blocks decimal-encoded IPv4 hostnames', () => {
        const result = validateUrlForSSRF('http://2130706433/');
        expect(result.allowed).toBe(false);
        expect(String(result.reason)).toMatch(/decimal-encoded IP address|blocked internal\/private address/);
      });

      it('blocks octal-encoded IPv4 hostnames', () => {
        const result = validateUrlForSSRF('http://0177.0.0.1/');
        expect(result.allowed).toBe(false);
        expect(String(result.reason)).toMatch(/octal-encoded IP address|blocked internal\/private address/);
      });
    });

    describe('allows valid URLs', () => {
      it('allows https://api.anthropic.com', () => {
        expect(validateUrlForSSRF('https://api.anthropic.com/v1').allowed).toBe(true);
      });

      it('allows https://custom-proxy.example.com', () => {
        expect(validateUrlForSSRF('https://custom-proxy.example.com/v1').allowed).toBe(true);
      });

      it('allows http:// for non-production (with warning)', () => {
        expect(validateUrlForSSRF('http://example.com').allowed).toBe(true);
      });
    });

    describe('handles invalid inputs', () => {
      it('rejects empty string', () => {
        expect(validateUrlForSSRF('').allowed).toBe(false);
      });

      it('rejects non-string input', () => {
        expect(validateUrlForSSRF(null as any).allowed).toBe(false);
        expect(validateUrlForSSRF(undefined as any).allowed).toBe(false);
      });

      it('rejects malformed URLs', () => {
        expect(validateUrlForSSRF('not-a-url').allowed).toBe(false);
      });
    });
  });

  describe('validateAnthropicBaseUrl', () => {
    it('blocks internal IPs', () => {
      expect(validateAnthropicBaseUrl('http://127.0.0.1:8080').allowed).toBe(false);
    });

    it('allows valid external URLs', () => {
      expect(validateAnthropicBaseUrl('https://api.anthropic.com').allowed).toBe(true);
    });

    describe('allowLoopbackPort option', () => {
      const PORT = 33177;
      const loopback = `http://127.0.0.1:${PORT}`;

      it('allows http://127.0.0.1:<port> for exactly that port, without a warning', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
          expect(validateAnthropicBaseUrl(loopback, { allowLoopbackPort: PORT })).toEqual({ allowed: true });
          expect(validateAnthropicBaseUrl(`http://localhost:${PORT}`, { allowLoopbackPort: PORT })).toEqual({ allowed: true });
          expect(warn).not.toHaveBeenCalled();
        } finally {
          warn.mockRestore();
        }
      });

      it('still blocks loopback without the option', () => {
        expect(validateAnthropicBaseUrl(loopback).allowed).toBe(false);
        expect(validateAnthropicBaseUrl(loopback, {}).allowed).toBe(false);
      });

      it('denies any other port', () => {
        expect(validateAnthropicBaseUrl(`http://127.0.0.1:${PORT + 1}`, { allowLoopbackPort: PORT }).allowed).toBe(false);
        expect(validateAnthropicBaseUrl('http://127.0.0.1', { allowLoopbackPort: PORT }).allowed).toBe(false);
      });

      it('accepts the HTTP default port 80 whether or not the URL writes it', () => {
        expect(validateAnthropicBaseUrl('http://127.0.0.1:80', { allowLoopbackPort: 80 })).toEqual({ allowed: true });
        expect(validateAnthropicBaseUrl('http://127.0.0.1', { allowLoopbackPort: 80 })).toEqual({ allowed: true });
        expect(validateAnthropicBaseUrl('https://127.0.0.1', { allowLoopbackPort: 80 }).allowed).toBe(false);
      });

      it('denies https on the loopback address', () => {
        expect(validateAnthropicBaseUrl(`https://127.0.0.1:${PORT}`, { allowLoopbackPort: PORT }).allowed).toBe(false);
      });

      it('denies private and metadata addresses even on the allowed port', () => {
        expect(validateAnthropicBaseUrl(`http://10.0.0.1:${PORT}`, { allowLoopbackPort: PORT }).allowed).toBe(false);
        expect(validateAnthropicBaseUrl(`http://169.254.169.254:${PORT}`, { allowLoopbackPort: PORT }).allowed).toBe(false);
        expect(validateAnthropicBaseUrl(`http://[::1]:${PORT}`, { allowLoopbackPort: PORT }).allowed).toBe(false);
      });

      it('denies credentials in the URL and cloud metadata paths', () => {
        expect(validateAnthropicBaseUrl(`http://user:pw@127.0.0.1:${PORT}`, { allowLoopbackPort: PORT }).allowed).toBe(false);
        expect(validateAnthropicBaseUrl(`${loopback}/latest/meta-data`, { allowLoopbackPort: PORT }).allowed).toBe(false);
        expect(validateAnthropicBaseUrl(`${loopback}/computeMetadata/v1/`, { allowLoopbackPort: PORT }).allowed).toBe(false);
      });

      it('gives a lookalike host the same result with and without the option', () => {
        const lookalike = `http://127.0.0.1.evil.example:${PORT}`;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
          expect(validateAnthropicBaseUrl(lookalike, { allowLoopbackPort: PORT }))
            .toEqual(validateAnthropicBaseUrl(lookalike));
        } finally {
          warn.mockRestore();
        }
      });

      it.each([0, 65536, 1.5, Number.NaN, -1])('ignores an invalid port value: %s', (invalid) => {
        expect(validateAnthropicBaseUrl(loopback, { allowLoopbackPort: invalid }).allowed).toBe(false);
      });

      it('leaves validateUrlForSSRF unchanged for loopback', () => {
        expect(validateUrlForSSRF(loopback).allowed).toBe(false);
      });
    });
  });
});

describe('IPv6 non-public range coverage', () => {
  it.each([
    'fc00::1', 'fc01::1', 'fd00::1', 'fdff:ffff::1',
    'fe80::1', 'fe90::1', 'febf:ffff::1', '::', 'ff02::1',
    'FC01:0000:0000:0000:0000:0000:0000:0001', 'FDFF::1', 'FEBF::1',
  ])('blocks literal %s', (host) => {
    expect(validateUrlForSSRF(`https://[${host}]/api`).allowed).toBe(false);
  });

  it.each(['fbff::1', 'fe00::1', 'fec0::1'])(
    'preserves an address outside the blocked prefixes: %s',
    (host) => {
      expect(validateUrlForSSRF(`https://[${host}]/api`).allowed).toBe(true);
    },
  );

  it('preserves a public IPv6 endpoint', () => {
    expect(validateUrlForSSRF('https://[2001:4860:4860::8888]/api').allowed).toBe(true);
  });
});

describe('isBlockedAddress: the addresses a name may resolve to', () => {
  it.each([
    '::1', '::', 'fc00::1', 'fe80::1', '::ffff:7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001::1',
  ])('blocks %s', (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it('judges an IPv6 address that embeds an IPv4 address by that IPv4 address', () => {
    expect(isBlockedAddress('64:ff9b::a00:5')).toBe(true); // NAT64 of 10.0.0.5
    expect(isBlockedAddress('2002:a00:5::')).toBe(true); // 6to4 of 10.0.0.5
    expect(isBlockedAddress('64:ff9b::5db8:d822')).toBe(false); // NAT64 of 93.184.216.34
  });

  it('lets a public IPv6 address through', () => {
    expect(isBlockedAddress('2606:4700:4700::1111')).toBe(false);
  });
});

describe('validateServiceUrl', () => {
  const loopbackHttp = { allowLoopbackHttp: true };

  it.each([
    'https://hindsight.example.com',
    'https://192.168.1.20:8443',
    'https://127.0.0.1:8443',
  ])('accepts https service %s without the loopback option', (url) => {
    expect(validateServiceUrl(url).allowed).toBe(true);
  });

  it.each([
    'http://localhost:8888',
    'http://127.0.0.1:8888',
    'http://[::1]:8888',
  ])('accepts plain http only for loopback %s when allowed', (url) => {
    expect(validateServiceUrl(url, loopbackHttp).allowed).toBe(true);
  });

  it.each([
    'http://example.com',
    'http://127.0.0.1.example.com',
    'http://192.168.1.20:8888',
    'http://[::2]:8888',
  ])('refuses plain http to a non-loopback host %s', (url) => {
    expect(validateServiceUrl(url, loopbackHttp).allowed).toBe(false);
  });

  it('refuses plain http to loopback when the loopback option is off', () => {
    expect(validateServiceUrl('http://127.0.0.1:8888').allowed).toBe(false);
  });

  it.each(['ftp://127.0.0.1', 'file:///etc/hosts', 'not a url', ''])('refuses %j', (url) => {
    expect(validateServiceUrl(url, loopbackHttp).allowed).toBe(false);
  });
});

describe('validatePublicHttpUrl', () => {
  it('rejects a name-level violation without resolving the name', async () => {
    const resolver = vi.fn(async () => ['93.184.216.34']);

    const result = await validatePublicHttpUrl('http://169.254.169.254/latest/meta-data/', { resolver });

    expect(result.allowed).toBe(false);
    expect(resolver).not.toHaveBeenCalled();
  });

  it('rejects a name that resolves to a private address', async () => {
    const result = await validatePublicHttpUrl('https://mcp.example.com/mcp', {
      resolver: async () => ['10.0.0.1'],
    });

    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('blocked internal/private address');
  });

  it('rejects an IPv4-mapped IPv6 address that maps to a private range', async () => {
    const result = await validatePublicHttpUrl('https://mcp.example.com/mcp', {
      resolver: async () => ['::ffff:10.0.0.1'],
    });

    expect(result.allowed).toBe(false);
  });

  it('rejects when any one of several resolved addresses is private', async () => {
    const result = await validatePublicHttpUrl('https://mcp.example.com/mcp', {
      resolver: async () => ['93.184.216.34', '192.168.1.5'],
    });

    expect(result.allowed).toBe(false);
  });

  it('allows a name whose addresses are all public and returns the checked addresses', async () => {
    const result = await validatePublicHttpUrl('https://mcp.example.com/mcp', {
      resolver: async () => ['93.184.216.34', '2606:2800:220:1::1'],
    });

    expect(result).toEqual({ allowed: true, addresses: ['93.184.216.34', '2606:2800:220:1::1'] });
  });

  it('rejects a name that resolves to no address', async () => {
    const result = await validatePublicHttpUrl('https://mcp.example.com/mcp', { resolver: async () => [] });

    expect(result.allowed).toBe(false);
  });

  it('rejects a name whose resolution fails', async () => {
    const result = await validatePublicHttpUrl('https://mcp.example.com/mcp', {
      resolver: async () => {
        throw new Error('ENOTFOUND');
      },
    });

    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('could not be resolved');
  });

  it.each([
    '100.100.100.200',
    '192.0.0.5',
    '192.0.2.7',
    '198.18.0.1',
    '198.51.100.9',
    '203.0.113.9',
    '240.0.0.1',
    '255.255.255.255',
    '127.0.0.1',
    '::1',
    'fd00::1',
    'fe80::1',
    '64:ff9b::7f00:1',
    '64:ff9b:1::1',
    '64:ff9b:1:ffff::1',
    'fec0::1',
    '2001::1',
    '2001:0:4136:e378:8000:63bf:3fff:fdd2',
    '2002:c000:201::1',
    '2001:db8::1',
    '3fff::1',
    '3fff:0fff:ffff::1',
    '100::1',
    '::7f00:1',
    '::ffff:7f00:1',
  ])('rejects a name that resolves to the non-public address %s', async (address) => {
    const result = await validatePublicHttpUrl('https://mcp.example.com/mcp', { resolver: async () => [address] });

    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('blocked internal/private address');
  });

  it.each(['3fff:1000::1', '3ffe:ffff::1'])('allows an address just outside 3fff::/20: %s', async (address) => {
    const result = await validatePublicHttpUrl('https://mcp.example.com/mcp', { resolver: async () => [address] });

    expect(result.allowed).toBe(true);
  });

  it('checks an IP literal without a resolver', async () => {
    const result = await validatePublicHttpUrl('https://93.184.216.34/mcp');

    expect(result).toEqual({ allowed: true, addresses: ['93.184.216.34'] });
  });

  it('does not resolve an IP literal, even when a resolver is given', async () => {
    const resolver = vi.fn(async () => ['93.184.216.34']);

    const result = await validatePublicHttpUrl('https://93.184.216.34/mcp', { resolver });

    expect(resolver).not.toHaveBeenCalled();
    expect(result.allowed).toBe(true);
  });

  it('gives up on a name whose lookup does not answer within 5 seconds', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(lookup).mockReturnValueOnce(new Promise(() => {}) as never);

      const pending = validatePublicHttpUrl('https://slow.example.com/mcp');
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await pending;

      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('could not be resolved');
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes a bracketed public IPv6 literal without the brackets', async () => {
    const result = await validatePublicHttpUrl('https://[2606:2800:220:1::1]/mcp');

    expect(result).toEqual({ allowed: true, addresses: ['2606:2800:220:1::1'] });
  });

  it('resolves a name with the default resolver, all addresses and verbatim, and checks them', async () => {
    vi.mocked(lookup).mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }] as never);

    const result = await validatePublicHttpUrl('https://mcp.example.com/mcp');

    expect(lookup).toHaveBeenCalledWith('mcp.example.com', { all: true, verbatim: true });
    expect(result).toEqual({ allowed: true, addresses: ['93.184.216.34'] });
  });
});
