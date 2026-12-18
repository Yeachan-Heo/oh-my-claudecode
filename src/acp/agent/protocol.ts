/**
 * OMC as an ACP agent: JSON-RPC 2.0 over stdio, one JSON object per line. The editor is the client.
 * Everything except protocol messages goes to stderr, so stdout stays a clean protocol stream.
 */
import type { Readable, Writable } from 'node:stream';
import { ACP_PROTOCOL_VERSION } from './config.js';
import { AcpError, JsonRpcError, JsonRpcPeer, maxMessageBytes } from '../jsonrpc.js';

export interface AcpAgentIo {
  input: Readable;
  output: Writable;
  env?: NodeJS.ProcessEnv;
}

/** The code JsonRpcPeer reports when its input ends. That is a normal stop, not an error. */
const CLOSED = 'ACP_CLOSED';

/**
 * Serves one editor connection until its input ends. Resolves on a normal end; rejects with an
 * AcpError on a fatal protocol error (for example ACP_MESSAGE_TOO_LARGE).
 */
export function runAcpAgent(io: AcpAgentIo): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const limit = maxMessageBytes(io.env ?? process.env);
    new AcpAgentServer(io.input, io.output, limit, (error) => {
      if (error.code === CLOSED) resolve();
      else reject(error);
    });
  });
}

class AcpAgentServer {
  private readonly peer: JsonRpcPeer;

  constructor(input: Readable, output: Writable, limit: number, onFatal: (error: AcpError) => void) {
    this.peer = new JsonRpcPeer(
      input,
      output,
      {
        onRequest: (method, params) => this.dispatch(method, params),
        onNotification: () => undefined,
        onFatal,
      },
      limit,
    );
  }

  private async dispatch(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return this.initialize(params);
      default:
        throw new JsonRpcError(-32601, `method not found: ${method}`);
    }
  }

  private initialize(_params: unknown): unknown {
    return {
      protocolVersion: ACP_PROTOCOL_VERSION,
      agentCapabilities: { loadSession: false },
      authMethods: [],
    };
  }
}
