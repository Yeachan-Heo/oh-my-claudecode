import { describe, it, expect } from 'vitest';
import { rpcMethods } from '../rpc.js';

describe('rpcMethods', () => {
  it('uses the pre-1.0 method names for protocolVersion 0.3.0', () => {
    expect(rpcMethods({ protocolVersion: '0.3.0' })).toEqual({
      send: 'message/send',
      get: 'tasks/get',
      cancel: 'tasks/cancel',
    });
  });

  it('uses the 1.0 method names for protocolVersion 1.0', () => {
    expect(rpcMethods({ protocolVersion: '1.0' })).toEqual({
      send: 'SendMessage',
      get: 'GetTask',
      cancel: 'CancelTask',
    });
  });

  it('uses the 1.0 method names when the card has no protocolVersion', () => {
    expect(rpcMethods({ name: 'Ping' })).toEqual({
      send: 'SendMessage',
      get: 'GetTask',
      cancel: 'CancelTask',
    });
  });

  it('rejects a protocolVersion that is not a version string', () => {
    expect(() => rpcMethods({ protocolVersion: 'latest' })).toThrow('protocolVersion');
  });
});
