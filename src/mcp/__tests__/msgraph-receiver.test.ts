import { request as httpRequest } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type MsgraphReceiverConfig, type MsgraphReceiver, readReceiverConfig, startReceiver } from '../sources/msgraph.js';

const CLIENT_STATE = 'client-state-for-tests';
const RESOURCE = 'communications/onlineMeetings/getAllTranscripts';

function receiverConfig(overrides: Partial<MsgraphReceiverConfig> = {}): MsgraphReceiverConfig {
  return {
    clientState: CLIENT_STATE,
    acceptedResources: [RESOURCE, 'communications/onlineMeetings*'],
    allowedCidrs: [],
    bind: '127.0.0.1',
    port: 0,
    path: '/msgraph',
    maxBodyBytes: 1024 * 1024,
    ...overrides,
  };
}

interface Reply {
  status: number;
  contentType: string | undefined;
  body: string;
}

function call(port: number, method: string, path: string, body?: string, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          contentType: res.headers['content-type'],
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      );
    });
    req.on('error', reject);
    req.end(body);
  });
}

function batch(id: string, resource = RESOURCE, clientState = CLIENT_STATE): string {
  return JSON.stringify({ value: [{ id, subscriptionId: 'sub-1', changeType: 'created', resource, clientState }] });
}

let receiver: MsgraphReceiver | undefined;

afterEach(async () => {
  await receiver?.close();
  receiver = undefined;
});

async function start(overrides: Partial<MsgraphReceiverConfig> = {}) {
  const onNotification = vi.fn();
  receiver = await startReceiver({ config: receiverConfig(overrides), onNotification });
  return { port: receiver.port, onNotification };
}

describe('msgraph receiver response codes', () => {
  it('answers the validation token, the notification codes, /health and the Origin refusal', async () => {
    const { port, onNotification } = await start();

    const validation = await call(port, 'GET', '/msgraph?validationToken=abc%20d');
    expect(validation.status).toBe(200);
    expect(validation.contentType).toMatch(/^text\/plain/);
    expect(validation.body).toBe('abc d');

    expect(await call(port, 'POST', '/msgraph', batch('n-1'))).toMatchObject({ status: 202, body: '' });
    expect(await call(port, 'POST', '/msgraph', batch('n-2', RESOURCE, 'wrong-state'))).toMatchObject({ status: 403 });
    expect(await call(port, 'POST', '/msgraph', '{not json')).toMatchObject({ status: 400 });
    expect(await call(port, 'POST', '/msgraph', batch('n-3', 'mail/messages'))).toMatchObject({ status: 400 });
    expect(await call(port, 'GET', '/msgraph')).toMatchObject({ status: 400 });
    expect(await call(port, 'POST', '/msgraph', batch('n-4'), { Origin: 'https://evil.example' })).toMatchObject({ status: 403 });

    expect(onNotification).toHaveBeenCalledTimes(1);
    expect(onNotification.mock.calls[0][0]).toMatchObject({ id: 'n-1', resource: RESOURCE, changeType: 'created' });

    const health = await call(port, 'GET', '/health');
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toMatchObject({ accepted: 1, rejected: 5 });
  });

  it('refuses the whole batch when one notification carries a wrong clientState', async () => {
    const { port, onNotification } = await start();
    const body = JSON.stringify({
      value: [
        { id: 'good', subscriptionId: 'sub-1', changeType: 'created', resource: RESOURCE, clientState: CLIENT_STATE },
        { id: 'bad', subscriptionId: 'sub-1', changeType: 'created', resource: RESOURCE, clientState: 'wrong' },
      ],
    });
    expect(await call(port, 'POST', '/msgraph', body)).toMatchObject({ status: 403 });
    expect(onNotification).not.toHaveBeenCalled();
  });

  it('answers the validation token to a POST with the same query', async () => {
    const { port } = await start();
    expect(await call(port, 'POST', '/msgraph?validationToken=t-9')).toMatchObject({ status: 200, body: 't-9' });
  });

  it('gives one notification for a repeated id', async () => {
    const { port, onNotification } = await start();
    expect(await call(port, 'POST', '/msgraph', batch('same'))).toMatchObject({ status: 202 });
    expect(await call(port, 'POST', '/msgraph', batch('same'))).toMatchObject({ status: 202 });
    expect(onNotification).toHaveBeenCalledTimes(1);
  });

  it('accepts a resource that a trailing * prefix in the accepted list covers', async () => {
    const { port, onNotification } = await start({ acceptedResources: ['communications/onlineMeetings*'] });
    const resource = "users/USER-1/onlineMeetings('MEET-1')/transcripts('TR-1')";
    expect(await call(port, 'POST', '/msgraph', batch('p-1', resource))).toMatchObject({ status: 202 });
    expect(onNotification.mock.calls[0][0]).toMatchObject({ resource });
  });

  it.each([
    ['communications/onlineMeetings/getAllTranscripts', 202],
    ['communications/onlineMeetings/MEET-1/transcripts', 202],
    ['users/USER-1/onlineMeetings/getAllTranscripts', 202],
    ['users/USER-2/onlineMeetings/getAllTranscripts', 400],
  ])('checks a transcript against the accepted subscription %s', async (accepted, status) => {
    const { port } = await start({ acceptedResources: [accepted] });
    const resource = "users/USER-1/onlineMeetings('MEET-1')/transcripts('TR-1')";
    expect(await call(port, 'POST', '/msgraph', batch('s-1', resource))).toMatchObject({ status });
  });

  it.each([
    ['users/*', 202],
    ['users/USER-2/onlineMeetings(*', 400],
  ])('checks a recording with a quoted user id against the accepted entry %s', async (accepted, status) => {
    const { port } = await start({ acceptedResources: [accepted] });
    const resource = "users('USER-1')/onlineMeetings('MEET-1')/recordings('REC-1')";
    expect(await call(port, 'POST', '/msgraph', batch('q-1', resource))).toMatchObject({ status });
  });

  it('takes a notification without an id, once per event', async () => {
    const { port, onNotification } = await start({ acceptedResources: ['chats*'] });
    const post = (item: Record<string, unknown>) =>
      call(port, 'POST', '/msgraph', JSON.stringify({ value: [{ subscriptionId: 'sub-1', clientState: CLIENT_STATE, resource: 'chats/1', ...item }] }));
    const updated = (etag: string) => ({ changeType: 'updated', resourceData: { '@odata.etag': etag } });
    for (const item of [{ changeType: 'created' }, { changeType: 'created' }, updated('v1'), updated('v1'), updated('v2')]) {
      expect(await post(item)).toMatchObject({ status: 202 });
    }
    expect(onNotification).toHaveBeenCalledTimes(3);
    // Without an etag, two updates cannot be told from a repeat, so neither is dropped.
    await post({ changeType: 'updated' });
    await post({ changeType: 'updated' });
    expect(onNotification).toHaveBeenCalledTimes(5);
    expect(new Set(onNotification.mock.calls.map(([item]) => item.id)).size).toBe(5);
  });

  it('gives one event for a transcript that two subscriptions deliver, and one for each missed reminder without an id', async () => {
    const { port, onNotification } = await start({ acceptedResources: [RESOURCE] });
    const resource = "users/USER-1/onlineMeetings('MEET-1')/transcripts('TR-1')";
    const post = (items: Record<string, unknown>[]) => call(port, 'POST', '/msgraph', JSON.stringify({ value: items }));
    const transcript = (subscriptionId: string) => ({ subscriptionId, changeType: 'created', resource, clientState: CLIENT_STATE });
    expect(await post([transcript('sub-1')])).toMatchObject({ status: 202 });
    expect(await post([transcript('sub-2')])).toMatchObject({ status: 202 });
    expect(onNotification).toHaveBeenCalledTimes(1);

    const missed = { subscriptionId: 'sub-1', lifecycleEvent: 'missed', clientState: CLIENT_STATE };
    expect(await post([missed])).toMatchObject({ status: 202 });
    expect(await post([missed])).toMatchObject({ status: 202 });
    expect(onNotification).toHaveBeenCalledTimes(3);
  });

  it('answers 404 on another path and 413 for a body over the limit', async () => {
    const { port, onNotification } = await start({ maxBodyBytes: 16 });
    expect(await call(port, 'GET', '/other')).toMatchObject({ status: 404 });
    expect(await call(port, 'POST', '/msgraph', batch('big'))).toMatchObject({ status: 413 });
    expect(onNotification).not.toHaveBeenCalled();
  });

  it('refuses a peer outside the allowed CIDR list', async () => {
    const { port, onNotification } = await start({ allowedCidrs: ['10.0.0.0/8'] });
    expect(await call(port, 'POST', '/msgraph', batch('cidr-1'))).toMatchObject({ status: 403 });
    expect(onNotification).not.toHaveBeenCalled();
  });

  it('accepts a peer inside the allowed CIDR list', async () => {
    const { port, onNotification } = await start({ allowedCidrs: ['127.0.0.0/8'] });
    expect(await call(port, 'POST', '/msgraph', batch('cidr-2'))).toMatchObject({ status: 202 });
    expect(onNotification).toHaveBeenCalledTimes(1);
  });
});

describe('readReceiverConfig', () => {
  const base = {
    OMC_MSGRAPH_CLIENT_STATE: 'state',
    OMC_MSGRAPH_ACCEPTED_RESOURCES: 'communications/onlineMeetings/getAllTranscripts, communications/onlineMeetings*',
    OMC_MSGRAPH_PORT: '8787',
  };

  it('reads the list and uses loopback and /msgraph when no bind or path is set', () => {
    expect(readReceiverConfig(base)).toEqual({
      clientState: 'state',
      acceptedResources: ['communications/onlineMeetings/getAllTranscripts', 'communications/onlineMeetings*'],
      allowedCidrs: [],
      bind: '127.0.0.1',
      port: 8787,
      path: '/msgraph',
      maxBodyBytes: 1024 * 1024,
    });
  });

  it('refuses to start without a client state', () => {
    expect(() => readReceiverConfig({ ...base, OMC_MSGRAPH_CLIENT_STATE: '' })).toThrow(/OMC_MSGRAPH_CLIENT_STATE/);
  });

  it('refuses to start without accepted resources', () => {
    expect(() => readReceiverConfig({ ...base, OMC_MSGRAPH_ACCEPTED_RESOURCES: ' , ' })).toThrow(/OMC_MSGRAPH_ACCEPTED_RESOURCES/);
  });

  it('refuses to start without a port', () => {
    expect(() => readReceiverConfig({ ...base, OMC_MSGRAPH_PORT: undefined })).toThrow(/OMC_MSGRAPH_PORT/);
  });

  it('refuses a bind outside loopback unless allowed CIDRs are set', () => {
    expect(() => readReceiverConfig({ ...base, OMC_MSGRAPH_BIND: '0.0.0.0' })).toThrow(/OMC_MSGRAPH_ALLOWED_CIDRS/);
    expect(
      readReceiverConfig({ ...base, OMC_MSGRAPH_BIND: '0.0.0.0', OMC_MSGRAPH_ALLOWED_CIDRS: '10.0.0.0/8' }).allowedCidrs,
    ).toEqual(['10.0.0.0/8']);
  });

  it('refuses a CIDR entry that is not an address with a prefix', () => {
    expect(() => readReceiverConfig({ ...base, OMC_MSGRAPH_ALLOWED_CIDRS: 'not-an-address/8' })).toThrow(/OMC_MSGRAPH_ALLOWED_CIDRS/);
  });
});
