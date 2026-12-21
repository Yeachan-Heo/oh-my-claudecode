/**
 * The S3 provider: static files written to a bucket, signed with AWS Signature Version 4 on node:crypto (no SDK).
 * It works with S3, Cloudflare R2 and MinIO through OMC_ARTIFACT_S3_ENDPOINT, and uses path-style addresses.
 *
 * Ported in part from opencode packages/plugins/s3-artifacts/index.ts (MIT): the signer, the path encoding, the
 * credential chain (keys in the environment, then a profile in the shared credentials file) and the update that
 * deletes what the artifact no longer has. Written for OMC.
 */
import type { ArtifactProvider } from './core.js';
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
interface S3Credentials {
    readonly accessKeyId: string;
    readonly secretAccessKey: string;
    readonly sessionToken?: string;
}
/** The S3 settings. Throws on an invalid value; the publish reports it, so the tool list still builds. */
export declare function s3Config(env: NodeJS.ProcessEnv): S3Config;
/**
 * The keys to sign with: AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (with AWS_SESSION_TOKEN), else the static keys of
 * the AWS_PROFILE profile (default: `default`) in AWS_SHARED_CREDENTIALS_FILE (default: ~/.aws/credentials). No other
 * credential store is read.
 */
export declare function readS3Credentials(env: NodeJS.ProcessEnv): S3Credentials;
/**
 * The S3 provider, or undefined when the bucket or the public base URL is not set. Its target is pinned to the
 * endpoint host, bucket and prefix, so a receipt written against one bucket is refused against another.
 */
export declare function s3Provider(env: NodeJS.ProcessEnv): ArtifactProvider | undefined;
export {};
