import { beforeEach, describe, expect, it, vi } from 'vitest';
import { admitMail, DmarcTemporaryError, mailauthInstalled, type AdmitConfig, type Mailauth, type MailauthLoader } from '../admit.js';

// mailauth is replaced by a loader that the test passes in. Nothing is mocked at module level, so a missing package is
// simulated by a loader that rejects the way the import of an absent package does.
const authenticate = vi.fn();
const fakeMailauth: MailauthLoader = async () => ({ authenticate: authenticate as unknown as Mailauth['authenticate'] });
const missingMailauth: MailauthLoader = async () => {
  throw Object.assign(new Error("Cannot find package 'mailauth'"), { code: 'ERR_MODULE_NOT_FOUND' });
};

const NOW = Date.parse('2026-12-18T10:00:00Z');

function mail(headers: string[], body = 'Please make a backup.'): string {
  return `${headers.join('\r\n')}\r\n\r\n${body}\r\n`;
}

const fresh = (minutesAgo = 5) => `Date: ${new Date(NOW - minutesAgo * 60_000).toUTCString()}`;

function mailauthSays(result: 'pass' | 'none'): void {
  authenticate.mockResolvedValue({
    dmarc: result === 'pass' ? { status: { result: 'pass' } } : false,
  });
}

const config = (overrides: Partial<AdmitConfig> = {}): AdmitConfig => ({
  allowedSenders: ['szef@firma.pl'],
  maxAgeMinutes: 60,
  mailauth: fakeMailauth,
  ...overrides,
});

beforeEach(() => {
  authenticate.mockReset();
  mailauthSays('none');
});

describe('admitMail without the optional mailauth package', () => {
  it('admits from the pinned header at min asserted, without a DMARC check', async () => {
    const raw = mail(['From: szef@firma.pl', 'Authentication-Results: mx.example; dmarc=pass header.from=firma.pl', fresh()]);
    await expect(
      admitMail(raw, config({ authservId: 'mx.example', min: 'asserted', mailauth: missingMailauth }), NOW),
    ).resolves.toEqual({
      admitted: true,
      sender: 'szef@firma.pl',
      level: 'asserted',
      gate: 'list',
    });
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('throws a configuration error at min verified instead of refusing the mail', async () => {
    await expect(
      admitMail(mail(['From: szef@firma.pl', fresh()]), config({ mailauth: missingMailauth }), NOW),
    ).rejects.toThrow(/mailauth is not installed/);
  });

  it('reports a missing package as absent by its code, and throws any other load error', async () => {
    await expect(mailauthInstalled(missingMailauth)).resolves.toBe(false);
    await expect(mailauthInstalled(fakeMailauth)).resolves.toBe(true);
    await expect(
      mailauthInstalled(async () => {
        throw new Error('broken install');
      }),
    ).rejects.toThrow('broken install');
  });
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
    expect(authenticate).toHaveBeenCalledTimes(1);
  });

  it('gives asserted for a dmarc pass from the pinned server only, and refuses it at min verified', async () => {
    const raw = mail([
      'From: szef@firma.pl',
      'Authentication-Results: mx.example; dmarc=pass header.from=firma.pl',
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

  it.each([
    ['Date', fresh(), fresh(10)],
    ['Subject', 'Subject: Zrób kopię', 'Subject: Inny temat'],
    ['To', 'To: agent@example.com', 'To: obcy@example.com'],
    ['Content-Type', 'Content-Type: text/plain', 'Content-Type: text/html'],
    ['Content-Transfer-Encoding', 'Content-Transfer-Encoding: 7bit', 'Content-Transfer-Encoding: base64'],
  ])('refuses a message with two %s headers', async (_name, first, second) => {
    mailauthSays('pass');
    const raw = mail(['From: szef@firma.pl', first, second]);
    await expect(admitMail(raw, config(), NOW)).resolves.toEqual({ admitted: false, reason: 'duplicate-header' });
  });

  it('refuses a Date further ahead than the clock skew, and admits a small skew', async () => {
    mailauthSays('pass');
    const ahead = (minutes: number) => `Date: ${new Date(NOW + minutes * 60_000).toUTCString()}`;
    await expect(admitMail(mail(['From: szef@firma.pl', ahead(24 * 60)]), config(), NOW)).resolves.toEqual({
      admitted: false,
      reason: 'date-in-future',
    });
    await expect(admitMail(mail(['From: szef@firma.pl', ahead(2)]), config(), NOW)).resolves.toMatchObject({
      admitted: true,
    });
  });

  it('refuses a From header that names two mailboxes, even when the first one is on the list', async () => {
    mailauthSays('pass');
    await expect(admitMail(mail(['From: szef@firma.pl, obcy@x.pl', fresh()]), config(), NOW)).resolves.toEqual({
      admitted: false,
      reason: 'invalid-from',
    });
    await expect(admitMail(mail(['From: "szef@firma.pl" <obcy@x.pl>', fresh()]), config(), NOW)).resolves.toEqual({
      admitted: false,
      reason: 'invalid-from',
    });
  });

  it('throws a temporary error on a DMARC DNS failure instead of refusing the mail', async () => {
    authenticate.mockResolvedValue({ dmarc: { status: { result: 'temperror' } } });
    await expect(admitMail(mail(['From: szef@firma.pl', fresh()]), config(), NOW)).rejects.toBeInstanceOf(
      DmarcTemporaryError,
    );
  });

  it('throws a temporary error when a DKIM key check hits a DNS failure, even when DMARC gives no answer', async () => {
    authenticate.mockResolvedValue({
      dmarc: { status: { result: 'none' } },
      dkim: { results: [{ status: { result: 'temperror' } }] },
    });
    await expect(admitMail(mail(['From: szef@firma.pl', fresh()]), config(), NOW)).rejects.toBeInstanceOf(
      DmarcTemporaryError,
    );
  });

  it('admits a mail whose DKIM key check hits a DNS failure when the pinned header already meets min', async () => {
    authenticate.mockResolvedValue({
      dmarc: { status: { result: 'none' } },
      dkim: { results: [{ status: { result: 'temperror' } }] },
    });
    const raw = mail(['From: szef@firma.pl', 'Authentication-Results: mx.example; dmarc=pass header.from=firma.pl', fresh()]);
    await expect(admitMail(raw, config({ authservId: 'mx.example', min: 'asserted' }), NOW)).resolves.toMatchObject({
      admitted: true,
      level: 'asserted',
    });
  });

  it('still throws a temporary error at min verified when only the pinned header passes', async () => {
    authenticate.mockResolvedValue({
      dmarc: { status: { result: 'none' } },
      dkim: { results: [{ status: { result: 'temperror' } }] },
    });
    const raw = mail(['From: szef@firma.pl', 'Authentication-Results: mx.example; dmarc=pass header.from=firma.pl', fresh()]);
    await expect(admitMail(raw, config({ authservId: 'mx.example' }), NOW)).rejects.toBeInstanceOf(DmarcTemporaryError);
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
