import type { ContainerRuntime } from '../../team/container-launch.js';
import type { PrepareContext } from './prepare.js';
/** Maven and Temurin JDK 21 image; the digest is the index digest of the tag, resolved on the Docker Hub tag API. */
export declare const JAVA_IMAGE = "maven:3.9.11-eclipse-temurin-21@sha256:6fdc855a6ed81d288ca7ca37ac6ff5e9308b612485c0801d70b25a858c83d237";
/** Default Maven mirror for the seed; it is the only egress the seed settings name. */
export declare const DEFAULT_MIRROR = "https://repo.maven.apache.org/maven2";
export declare const JAVA_ARMS: readonly ["head", "base"];
export type JavaArm = (typeof JAVA_ARMS)[number];
/** A refusal carries the exit code the command returns: 2 for an unpinned image, 4 for a host-seeded directory, 1 otherwise. */
export declare class JavaRefusal extends Error {
    readonly exitCode: number;
    constructor(exitCode: number, message: string);
}
export interface SeedMarker {
    schema: 1;
    arm: JavaArm;
    sha: string;
    pr: number;
    image: string;
    mirror: string;
    credentialFree: true;
    gate: null;
    attestation: {
        container: string;
        boundary: string;
        mirror: string;
    };
}
export interface BatteryResult {
    exitCode: number;
    logFile: string;
}
export declare function assertPinnedImage(image: string): void;
export declare function parseArm(value: string): JavaArm;
export declare function armSha(context: PrepareContext, arm: JavaArm): string;
export declare function sourceDir(roundDir: string, arm: JavaArm): string;
export declare function m2RepoDir(roundDir: string, arm: JavaArm): string;
/**
 * Removes `<repositories>` and `<pluginRepositories>`, and the build `<extensions>` (the ones that list `<extension>`,
 * so a plugin's `<extensions>true</extensions>` stays). A regex strip, not an XML parser.
 */
export declare function stripPomRepositories(xml: string): string;
/** Settings the seed and the battery get: one mirror for every repository, and no credentials. */
export declare function mirrorSettings(mirror: string): string;
export interface SeedOptions {
    roundDir: string;
    context: PrepareContext;
    arm: JavaArm;
    runtime: ContainerRuntime;
    image: string;
    mirror: string;
}
/** Seeds one arm's Maven repository in a container and writes its seed.json marker. Refuses before any container starts. */
export declare function seedArm(options: SeedOptions): SeedMarker;
export interface BatteryOptions {
    roundDir: string;
    context: PrepareContext;
    arm: JavaArm;
    runtime: ContainerRuntime;
    image: string;
    timeoutSec: number;
    /** Maven goals and options, appended after the fixed offline prefix. */
    mavenArgs: readonly string[];
    /** A writing row: runs on its own read-write copy of the arm's repository. */
    writableRow?: string;
}
/** Runs Maven offline with --network none against the arm's seeded repository, mounted read-only unless a row writes. */
export declare function runBattery(options: BatteryOptions): BatteryResult;
