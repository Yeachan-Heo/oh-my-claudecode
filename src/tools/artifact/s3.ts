/**
 * The S3 provider: static files written to a bucket, signed with AWS Signature Version 4 on node:crypto (no SDK).
 * It works with S3, Cloudflare R2 and MinIO through OMC_ARTIFACT_S3_ENDPOINT, and uses path-style addresses.
 *
 * Ported in part from opencode packages/plugins/s3-artifacts/index.ts (MIT): the signer, the path encoding, the
 * credential chain (keys in the environment, then a profile in the shared credentials file) and the update that
 * deletes what the artifact no longer has. Written for OMC.
 */

import { createHash, createHmac } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { redactTokens } from '../../notifications/redact.js';
import type { ArtifactProvider, ArtifactPublishRequest, ArtifactPublishResult } from './core.js';

interface S3Config {
  readonly bucket: string;
  /** Folder in the bucket that holds every artifact, without slashes at either end. */
  readonly prefix: string;
  readonly region: string;
  /** The API origin, without a trailing slash. Requests use path-style addresses under it. */
  readonly endpoint: string;
  readonly endpointHost: string;
  /** The URL readers open the bucket at, without a trailing slash. */
  readonly publicBaseUrl: string;
}

function httpUrl(value: string, name: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an http or https URL.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${name} must be an http or https URL.`);
  return url;
}

interface S3Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

/** The provider is registered when the bucket and the public base URL are both set. */
function s3Configured(env: NodeJS.ProcessEnv): boolean {
  return (env.OMC_ARTIFACT_S3_BUCKET?.trim() ?? '') !== '' && (env.OMC_ARTIFACT_S3_PUBLIC_BASE_URL?.trim() ?? '') !== '';
}

/** The S3 settings. Throws on an invalid value; the publish reports it, so the tool list still builds. */
export function s3Config(env: NodeJS.ProcessEnv): S3Config {
  const bucket = env.OMC_ARTIFACT_S3_BUCKET?.trim() ?? '';
  const publicBaseUrl = env.OMC_ARTIFACT_S3_PUBLIC_BASE_URL?.trim() ?? '';
  if (bucket.includes('/')) throw new Error('OMC_ARTIFACT_S3_BUCKET is a bucket name, without slashes.');
  const region = env.OMC_ARTIFACT_S3_REGION?.trim() || env.AWS_REGION || env.AWS_DEFAULT_REGION || 'us-east-1';
  const endpoint = (env.OMC_ARTIFACT_S3_ENDPOINT?.trim() || `https://s3.${region}.amazonaws.com`).replace(/\/+$/, '');
  const endpointUrl = httpUrl(endpoint, 'OMC_ARTIFACT_S3_ENDPOINT');
  httpUrl(publicBaseUrl, 'OMC_ARTIFACT_S3_PUBLIC_BASE_URL');
  return {
    bucket,
    prefix: (env.OMC_ARTIFACT_S3_PREFIX ?? '').trim().replace(/^\/+|\/+$/g, ''),
    region,
    endpoint,
    endpointHost: endpointUrl.host,
    publicBaseUrl: publicBaseUrl.replace(/\/+$/, ''),
  };
}

/** The `key = value` pairs of one profile section in an AWS credentials file. */
function profileKeys(text: string, profile: string): Record<string, string> {
  const keys: Record<string, string> = {};
  let inside = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      inside = header[1]?.trim() === profile;
      continue;
    }
    if (!inside || line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    const equals = line.indexOf('=');
    if (equals > 0) keys[line.slice(0, equals).trim()] = line.slice(equals + 1).trim();
  }
  return keys;
}

/**
 * The keys to sign with: AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (with AWS_SESSION_TOKEN), else the static keys of
 * the AWS_PROFILE profile (default: `default`) in AWS_SHARED_CREDENTIALS_FILE (default: ~/.aws/credentials). No other
 * credential store is read.
 */
export function readS3Credentials(env: NodeJS.ProcessEnv): S3Credentials {
  if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
    return {
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
      sessionToken: env.AWS_SESSION_TOKEN || undefined,
    };
  }
  const profile = env.AWS_PROFILE || 'default';
  const file = env.AWS_SHARED_CREDENTIALS_FILE || join(homedir(), '.aws', 'credentials');
  const keys = existsSync(file) ? profileKeys(readFileSync(file, 'utf8'), profile) : {};
  const accessKeyId = keys.aws_access_key_id;
  const secretAccessKey = keys.aws_secret_access_key;
  if (!accessKeyId || !secretAccessKey) {
    throw new Error(
      `S3 credentials not found: set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or the static keys of profile ${profile} in ${file}.`,
    );
  }
  return { accessKeyId, secretAccessKey, sessionToken: keys.aws_session_token || undefined };
}

const sha256Hex = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string): Buffer => createHmac('sha256', key).update(data).digest();

/** RFC 3986 for one path segment: encodeURIComponent also leaves !'()* alone, and SigV4 needs them encoded. */
const encodeSegment = (segment: string): string =>
  encodeURIComponent(segment).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

/** Joins path parts and encodes each segment, for a public URL. */
const urlPath = (...parts: string[]): string =>
  parts
    .join('/')
    .split('/')
    .filter((segment) => segment !== '')
    .map((segment) => encodeURIComponent(segment))
    .join('/');

/** One path-style request, signed with SigV4 for the s3 service. The host is signed but not sent: fetch sets it. */
async function s3Request(
  config: S3Config,
  credentials: S3Credentials,
  method: 'PUT' | 'DELETE',
  key: string,
  body?: Buffer,
  contentType?: string,
): Promise<void> {
  const endpoint = new URL(config.endpoint);
  const pathname = `/${[config.bucket, ...key.split('/')].map(encodeSegment).join('/')}`;
  const amzDate = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${config.region}/s3/aws4_request`;
  const payloadHash = sha256Hex(body ?? '');
  const signed: Record<string, string> = {
    host: endpoint.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (contentType !== undefined) signed['content-type'] = contentType;
  if (credentials.sessionToken !== undefined) signed['x-amz-security-token'] = credentials.sessionToken;
  const names = Object.keys(signed).sort();
  const canonicalRequest = [
    method,
    pathname,
    '',
    ...names.map((name) => `${name}:${signed[name]}`),
    '',
    names.join(';'),
    payloadHash,
  ].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, dateStamp), config.region), 's3'),
    'aws4_request',
  );
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  const sent: Record<string, string> = {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`,
  };
  if (contentType !== undefined) sent['content-type'] = contentType;
  if (credentials.sessionToken !== undefined) sent['x-amz-security-token'] = credentials.sessionToken;
  const response = await fetch(`${endpoint.origin}${pathname}`, {
    method,
    headers: sent,
    body: body === undefined ? undefined : new Uint8Array(body),
  });
  if (!response.ok) {
    const detail = redactTokens((await response.text()).slice(0, 300), { keyShapes: true });
    throw new Error(`S3 ${method} ${key} failed with ${response.status}${detail ? `: ${detail}` : ''}`);
  }
}

/**
 * The S3 provider, or undefined when the bucket or the public base URL is not set. Its target is pinned to the
 * endpoint host, bucket and prefix, so a receipt written against one bucket is refused against another.
 */
export function s3Provider(env: NodeJS.ProcessEnv): ArtifactProvider | undefined {
  if (!s3Configured(env)) return undefined;
  // The settings are read at each use, so an invalid value fails the publish or delete that needs it.
  const objectKey = (config: S3Config, artifactId: string, path: string): string =>
    [config.prefix, artifactId, path].filter((part) => part !== '').join('/');
  return {
    id: 's3',
    name: 'S3',
    capabilities: ['static'],
    target: async () => {
      const config = s3Config(env);
      return `s3:${config.endpointHost}/${config.bucket}/${config.prefix}`;
    },
    publish: async (request: ArtifactPublishRequest): Promise<ArtifactPublishResult> => {
      const config = s3Config(env);
      const credentials = readS3Credentials(env);
      for (const file of request.files) {
        await s3Request(config, credentials, 'PUT', objectKey(config, request.id, file.path), file.bytes, file.contentType);
      }
      const kept = new Set(request.files.map((file) => file.path));
      for (const old of request.previous?.objects ?? []) {
        if (!kept.has(old)) await s3Request(config, credentials, 'DELETE', objectKey(config, request.id, old));
      }
      return {
        status: 'published',
        url: `${config.publicBaseUrl}/${urlPath(config.prefix, request.id, request.entry)}`,
        objects: request.files.map((file) => file.path),
        state: null,
      };
    },
    remove: async (receipt) => {
      const config = s3Config(env);
      const credentials = readS3Credentials(env);
      for (const object of receipt.objects) {
        await s3Request(config, credentials, 'DELETE', objectKey(config, receipt.id, object));
      }
    },
  };
}
