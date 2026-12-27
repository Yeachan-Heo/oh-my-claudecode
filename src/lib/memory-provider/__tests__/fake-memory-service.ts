/**
 * Test double for an external memory service: a node:http server on 127.0.0.1 that records every request and
 * answers with what the test chooses. The production code never imports this module.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

export interface FakeRequest {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

export interface FakeReply {
  status: number;
  body?: string;
  headers?: Record<string, string>;
}

export interface FakeService {
  origin: string;
  requests: FakeRequest[];
  close(): Promise<void>;
}

/** 'hang' keeps the request open without an answer. */
export type FakeHandler = (request: FakeRequest) => FakeReply | 'hang';

export async function startFakeService(handler: FakeHandler): Promise<FakeService> {
  const requests: FakeRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      const request: FakeRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(request);
      const answer = handler(request);
      if (answer === 'hang') return;
      res.writeHead(answer.status, { 'content-type': 'application/json', ...(answer.headers ?? {}) });
      res.end(answer.body ?? '');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close(error => (error ? reject(error) : resolve()));
    }),
  };
}

export const TOKEN_ENV = 'OMC_EXTERNAL_MEMORY_TEST_TOKEN';
export const TOKEN = 'test-token-value';
export const SCOPE_USER = 'repo-memory';

/** A valid dialect: search as a POST with the scope in a filters object, records under /memories/. */
export const DIALECT = {
  dialectVersion: 1,
  id: 'fake-memory-v1',
  auth: 'authorization-token',
  search: {
    path: '/memories/search',
    queryField: 'query',
    userIdLocation: 'json.filters',
    userIdField: 'user_id',
    limitField: 'limit',
    collection: 'results',
  },
  record: {
    pathPrefix: '/memories/',
    pathSuffix: '',
    idField: 'id',
    contentField: 'memory',
    userIdField: 'user_id',
    notFound: 'http-404',
  },
};

export interface FixtureOptions {
  /** The autoRecall object, or false to leave it out. Default: a repository root at dir with the default timeout. */
  autoRecall?: Record<string, unknown> | false;
  /** The delete object, or false to leave it out. */
  delete?: Record<string, unknown> | false;
  /** The dialect object; the file is written from it. */
  dialect?: unknown;
  /** Raw provider object; overrides the default provider fields. */
  provider?: Record<string, unknown>;
}

/** Writes a dialect and a configuration into dir, and returns the environment that points at them. */
export function writeProviderFiles(dir: string, origin: string, options: FixtureOptions = {}): NodeJS.ProcessEnv {
  mkdirSync(dir, { recursive: true });
  const dialectPath = join(dir, 'dialect.json');
  writeFileSync(dialectPath, JSON.stringify(options.dialect ?? DIALECT));
  const config: Record<string, unknown> = {
    provider: { type: 'mem0', baseUrl: origin, tokenEnv: TOKEN_ENV, dialectPath, ...(options.provider ?? {}) },
    scope: { userId: SCOPE_USER },
  };
  if (options.autoRecall !== false) config.autoRecall = options.autoRecall ?? { repositoryRoot: dir, timeoutMs: 1500 };
  if (options.delete !== false && options.delete !== undefined) config.delete = options.delete;
  const configPath = join(dir, 'external-memory.json');
  writeFileSync(configPath, JSON.stringify(config));
  return { OMC_MEMORY_EXTERNAL_CONFIG: configPath, [TOKEN_ENV]: TOKEN };
}
