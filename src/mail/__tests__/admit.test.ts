import { authenticate, type AuthenticateResult } from 'mailauth';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { admitMail, type AdmitConfig } from '../admit.js';

vi.mock('mailauth', () => ({ authenticate: vi.fn() }));

const NOW = Date.parse('2026-12-18T10:00:00Z');

function mail(headers: string[], body = 'Please make a backup.'): string {
  return `${headers.join('\r\n')}\r\n\r\n${body}\r\n`;
}

const fresh = (minutesAgo = 5) => `Date: ${new Date(NOW - minutesAgo * 60_000).toUTCString()}`;

function mailauthSays(result: 'pass' | 'none'): void {
  vi.mocked(authenticate).mockResolvedValue({
    dmarc: result === 'pass' ? { status: { result: 'pass' } } : false,
  } as unknown as AuthenticateResult);
}

const config = (overrides: Partial<AdmitConfig> = {}): AdmitConfig => ({
  allowedSenders: ['szef@firma.pl'],
  maxAgeMinutes: 60,
  ...overrides,
});

beforeEach(() => {
  vi.mocked(authenticate).mockReset();
  mailauthSays('none');
});

describe('admitMail', () => {
  it('gives verified when mailauth shows a dmarc pass, and admits from the list', async () => {
    mailauthSays('pass');
    const raw = mail(['From: Szef <szef@firma.pl>', 'Subject: Zrób kopię', fresh()]);
    await expect(admitMail(raw, config(), NOW)).resolves.toEqual({
      admitted: true,
      sender: 'szef@firma.pl',
      level: 'verified',
      gate: 'list',
    });
    expect(vi.mocked(authenticate)).toHaveBeenCalledTimes(1);
  });

  it('gives asserted for a dmarc pass from the pinned server only, and refuses it at min verified', async () => {
    const raw = mail([
      'From: szef@firma.pl',
      'Authentication-Results: mx.example; dmarc=pass',
      fresh(),
    ]);
    const pinned = config({ authservId: 'mx.example' });
    await expect(admitMail(raw, pinned, NOW)).resolves.toEqual({
      admitted: false,
      reason: 'level-below-min',
      level: 'asserted',
    });
    await expect(admitMail(raw, { ...pinned, min: 'asserted' }, NOW)).resolves.toMatchObject({
      admitted: true,
      level: 'asserted',
    });
  });

  it('gives unverified when neither mailauth nor the pinned header passes', async () => {
    const raw = mail(['From: szef@firma.pl', 'Authentication-Results: other.example; dmarc=pass', fresh()]);
    await expect(admitMail(raw, config({ authservId: 'mx.example' }), NOW)).resolves.toMatchObject({
      admitted: false,
      reason: 'level-below-min',
    });
    await expect(admitMail(raw, config({ min: 'unverified' }), NOW)).resolves.toMatchObject({
      admitted: true,
      level: 'unverified',
    });
  });

  it('refuses a message with two From headers', async () => {
    const raw = mail(['From: szef@firma.pl', 'From: szef@firma.pl', fresh()]);
    await expect(admitMail(raw, config(), NOW)).resolves.toEqual({ admitted: false, reason: 'invalid-from' });
  });

  it('refuses a Reply-To from the list when the From is outside it', async () => {
    mailauthSays('pass');
    const raw = mail(['From: obcy@x.pl', 'Reply-To: szef@firma.pl', fresh()]);
    await expect(admitMail(raw, config(), NOW)).resolves.toEqual({ admitted: false, reason: 'sender-not-allowed' });
  });

  it('admits a whole domain given as @domain and not its subdomains', async () => {
    mailauthSays('pass');
    const domain = config({ allowedSenders: ['@firma.pl'] });
    await expect(admitMail(mail(['From: anna@firma.pl', fresh()]), domain, NOW)).resolves.toMatchObject({
      admitted: true,
      sender: 'anna@firma.pl',
    });
    await expect(admitMail(mail(['From: anna@dział.firma.pl', fresh()]), domain, NOW)).resolves.toEqual({
      admitted: false,
      reason: 'sender-not-allowed',
    });
  });

  it('refuses every mail when the list is empty', async () => {
    mailauthSays('pass');
    await expect(admitMail(mail(['From: szef@firma.pl', fresh()]), config({ allowedSenders: [] }), NOW)).resolves.toEqual({
      admitted: false,
      reason: 'account-disabled',
    });
  });

  it('refuses a message older than maxAgeMinutes', async () => {
    mailauthSays('pass');
    const twoDaysOld = mail(['From: szef@firma.pl', fresh(2 * 24 * 60)]);
    await expect(admitMail(twoDaysOld, config({ maxAgeMinutes: 60 }), NOW)).resolves.toEqual({
      admitted: false,
      reason: 'message-too-old',
    });
  });

  it('refuses a message without a usable Date header', async () => {
    mailauthSays('pass');
    await expect(admitMail(mail(['From: szef@firma.pl']), config(), NOW)).resolves.toEqual({
      admitted: false,
      reason: 'invalid-date',
    });
  });

  it('lets an address token admit only the sender it names', async () => {
    mailauthSays('pass');
    const tokens = { tok123: 'klient@x.pl' };
    const token = config({ tokens });
    const toToken = (from: string) => mail([`From: ${from}`, 'To: agent+tok123@example.com', fresh()]);
    await expect(admitMail(toToken('Klient <klient@x.pl>'), token, NOW)).resolves.toEqual({
      admitted: true,
      sender: 'klient@x.pl',
      level: 'verified',
      gate: 'token',
    });
    await expect(admitMail(toToken('inny@x.pl'), token, NOW)).resolves.toEqual({
      admitted: false,
      reason: 'sender-not-allowed',
    });
  });

  it('does not admit by a token whose address does not match', async () => {
    mailauthSays('pass');
    const raw = mail(['From: klient@x.pl', 'To: agent+zly@example.com', fresh()]);
    await expect(admitMail(raw, config({ tokens: { tok123: 'klient@x.pl' } }), NOW)).resolves.toEqual({
      admitted: false,
      reason: 'sender-not-allowed',
    });
  });
});
