/**
 * A fake embedding provider for tests: a local HTTP server on 127.0.0.1 that answers the Ollama (/api/embed) and the
 * OpenAI-compatible (/v1/embeddings) routes with a deterministic vector: a bag of words hashed into `dim` buckets.
 * It records every request, so tests can read what left the machine.
 */

import { createServer, type IncomingHttpHeaders, type Server } from 'http';
import type { AddressInfo } from 'net';

export interface RecordedRequest {
  path: string;
  headers: IncomingHttpHeaders;
  body: { model: string; input: string[] };
}

export interface FakeEmbeddingServer {
  url: string;
  requests: RecordedRequest[];
  /** Answers the next requests with these statuses before serving normally. */
  failWith: number[];
  /** Milliseconds to wait before each answer. */
  delayMs: number;
  /** OpenAI route only: answer with the rows in reverse order, to check that the client sorts them by index. */
  reverseOpenAiRows: boolean;
  /** When set, answer with this body instead of vectors. */
  rawBody: string | null;
  /** When set, answer 307 with this Location and no vectors. */
  redirectTo: string | null;
  close(): Promise<void>;
}

/** FNV-1a hash of each word, counted into `dim` buckets. Deterministic and dependency-free. */
export function hashEmbed(text: string, dim = 64): number[] {
  const vector = new Array<number>(dim).fill(0);
  for (const word of text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < word.length; i++) {
      hash ^= word.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    vector[hash % dim] += 1;
  }
  return vector;
}

export async function startFakeEmbeddingServer(dim = 64): Promise<FakeEmbeddingServer> {
  const state: FakeEmbeddingServer = {
    url: '',
    requests: [],
    failWith: [],
    delayMs: 0,
    reverseOpenAiRows: false,
    rawBody: null,
    redirectTo: null,
    close: () => Promise.resolve(),
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RecordedRequest['body'];
      state.requests.push({ path: req.url ?? '', headers: req.headers, body });
      const respond = () => {
        const status = state.failWith.shift();
        if (status !== undefined) {
          res.writeHead(status, { 'content-type': 'text/plain' });
          res.end('provider failure');
          return;
        }
        if (state.redirectTo !== null) {
          res.writeHead(307, { location: state.redirectTo, 'content-type': 'text/plain' });
          res.end('redirected');
          return;
        }
        if (state.rawBody !== null) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(state.rawBody);
          return;
        }
        const vectors = body.input.map((text) => hashEmbed(text, dim));
        res.writeHead(200, { 'content-type': 'application/json' });
        if (req.url === '/api/embed') {
          res.end(JSON.stringify({ model: body.model, embeddings: vectors }));
          return;
        }
        const rows = vectors.map((embedding, index) => ({ object: 'embedding', index, embedding }));
        if (state.reverseOpenAiRows) rows.reverse();
        res.end(JSON.stringify({ object: 'list', model: body.model, data: rows }));
      };
      if (state.delayMs > 0) setTimeout(respond, state.delayMs);
      else respond();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  state.url = `http://127.0.0.1:${port}`;
  state.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return state;
}
