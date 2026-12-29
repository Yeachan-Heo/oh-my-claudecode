/**
 * Artifacts: publish a folder of files to a public URL through a provider, and keep one receipt per artifact in
 * `.omc/artifacts/<id>.json`. This module holds what every provider shares: the artifact.json parser, the file
 * collection with its refusals, the capability check that runs before any upload, and the receipts.
 *
 * Ported in part from opencode packages/schema/src/artifact.ts and packages/plugins/*-artifacts (MIT): the manifest
 * fields, the public-only rule and the receipt that pins the destination. Written for OMC.
 */
import { z } from 'zod';
export type ArtifactCapability = 'static' | 'spa' | 'server' | 'sqlite' | 'kv' | 'blob' | 'cron';
export interface ArtifactFile {
    /** Path inside the published folder, with forward slashes. */
    readonly path: string;
    readonly bytes: Buffer;
    readonly contentType: string;
}
declare const bindingSchema: z.ZodObject<{
    name: z.ZodString;
    kind: z.ZodEnum<["sqlite", "kv", "blob"]>;
    migrations: z.ZodOptional<z.ZodArray<z.ZodEffects<z.ZodEffects<z.ZodString, string, string>, string, string>, "many">>;
}, "strict", z.ZodTypeAny, {
    name: string;
    kind: "sqlite" | "kv" | "blob";
    migrations?: string[] | undefined;
}, {
    name: string;
    kind: "sqlite" | "kv" | "blob";
    migrations?: string[] | undefined;
}>;
declare const cronSchema: z.ZodObject<{
    schedule: z.ZodString;
    path: z.ZodOptional<z.ZodString>;
}, "strict", z.ZodTypeAny, {
    schedule: string;
    path?: string | undefined;
}, {
    schedule: string;
    path?: string | undefined;
}>;
export type ArtifactBinding = z.infer<typeof bindingSchema>;
export type ArtifactCron = z.infer<typeof cronSchema>;
/**
 * The pathname a cron path names, as a request to it carries it: the query and the fragment are not part of the path a
 * cron guard compares. The path is read after a fixed origin, so `//tasks` stays a path and `/a/../tasks` resolves.
 */
export declare function cronPathname(path: string): string;
/** What an artifact deploys, from its artifact.json. Without one, every file is a public static file. */
export interface ArtifactManifest {
    /** The folder served as the public files, relative to the published folder. */
    readonly assets?: string;
    readonly spa: boolean;
    /** The server bundle: one ES module, relative to the published folder. */
    readonly server?: string;
    readonly bindings: readonly ArtifactBinding[];
    readonly crons: readonly ArtifactCron[];
}
/** Parses artifact.json. Unknown keys are refused, so a misspelled field never drops silently. */
export declare function parseArtifactManifest(json: unknown): ArtifactManifest;
export declare function contentTypeFor(path: string): string;
/**
 * Every file under `root`, sorted by path, read into memory. Refuses symbolic links, secret-named files, files over
 * 25 MiB, folders over 100 MiB, and text that holds a credential-shaped token. Nothing is sent before this returns.
 */
export declare function collectArtifactFiles(root: string): ArtifactFile[];
/** The capabilities a manifest needs; a provider that lacks one refuses the publish before any request. */
export declare function requiredCapabilities(manifest: ArtifactManifest): ArtifactCapability[];
/** What a publish saved: where it went, and the provider's own state for the next update or delete. */
export declare const artifactReceiptSchema: z.ZodObject<{
    id: z.ZodString;
    /**
     * `published` when the provider sent the files; `local` when no credentials let it send anything. A receipt written
     * before this field existed came from a provider that sent the files, so it reads as `published`.
     */
    status: z.ZodDefault<z.ZodEnum<["published", "local"]>>;
    provider: z.ZodString;
    /** The pinned destination. An update or delete against another destination is refused. */
    target: z.ZodString;
    url: z.ZodString;
    /** The published objects, by path relative to the artifact. */
    objects: z.ZodArray<z.ZodString, "many">;
    state: z.ZodUnknown;
    updated: z.ZodString;
}, "strip", z.ZodTypeAny, {
    provider: string;
    url: string;
    status: "published" | "local";
    id: string;
    target: string;
    updated: string;
    objects: string[];
    state?: unknown;
}, {
    provider: string;
    url: string;
    id: string;
    target: string;
    updated: string;
    objects: string[];
    state?: unknown;
    status?: "published" | "local" | undefined;
}>;
export type ArtifactReceipt = z.infer<typeof artifactReceiptSchema>;
export interface ArtifactPublishRequest {
    readonly id: string;
    /** The file the link opens: index.html when there is one, else the first file. */
    readonly entry: string;
    /** The public files, paths relative to the served folder. */
    readonly files: readonly ArtifactFile[];
    /** Server code and migrations, by path relative to the published folder. Never public. */
    readonly serverFiles: Readonly<Record<string, Buffer>>;
    readonly manifest: ArtifactManifest;
    /** The receipt of the previous publish of this artifact, if any. */
    readonly previous?: ArtifactReceipt;
    /** Saves a result before the provider does work that can fail after the upload, such as deleting earlier versions. */
    readonly record?: (result: ArtifactPublishResult) => void;
}
export interface ArtifactPublishResult {
    readonly status: 'published' | 'local';
    readonly url: string;
    readonly objects: readonly string[];
    readonly state: unknown;
    /** Earlier versions the provider could not delete. They stay public and are named in the publish output. */
    readonly leftPublic?: readonly string[];
}
export interface ArtifactProvider {
    readonly id: string;
    readonly name: string;
    readonly capabilities: readonly ArtifactCapability[];
    /** The destination this provider publishes to right now, such as s3:host/bucket/prefix. */
    target(): Promise<string>;
    publish(request: ArtifactPublishRequest): Promise<ArtifactPublishResult>;
    /** Removes what the receipt lists. Anything the receipt does not list stays. Throws, naming what stays public, when a removal fails. */
    remove(receipt: ArtifactReceipt): Promise<void>;
}
export type ArtifactProviders = Readonly<Record<string, ArtifactProvider>>;
export interface ArtifactDeps {
    /** The project root: relative folders resolve here, and receipts live under it. */
    readonly root: string;
    readonly providers: ArtifactProviders;
}
export interface ArtifactPublishArgs {
    readonly dir: string;
    readonly provider: string;
    readonly id?: string;
    readonly confirm_public?: boolean;
}
/** The artifact ID: the given one, checked, or a slug of the folder name with random digits. */
export declare function resolveArtifactId(given: string | undefined, dir: string): string;
/** Publishes one folder through `args.provider`. Every refusal happens before the provider is called. */
export declare function publishArtifact(args: ArtifactPublishArgs, deps: ArtifactDeps): Promise<string>;
/** Lists the receipts under `.omc/artifacts`. */
export declare function listArtifacts(deps: ArtifactDeps): string;
/** Deletes what the receipt lists, then the receipt. */
export declare function deleteArtifact(id: string, deps: ArtifactDeps): Promise<string>;
export {};
