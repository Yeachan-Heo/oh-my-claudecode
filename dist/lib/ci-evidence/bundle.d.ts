/**
 * The CI evidence bundle: the canonical record of one passing push run, with the SHA-256 of its canonical bytes
 * (without the artifact_sha256 field) stored as artifact_sha256.
 */
export interface CiBundleJob {
    name: string;
    steps: Array<{
        name: string;
        conclusion: string;
    }>;
}
export interface CiBundlePin {
    path: string;
    blob: string;
    sha256: string;
}
export interface CiBundleBody {
    v: 1;
    repository: string;
    repository_id: number;
    workflow_id: number;
    workflow_path: string;
    branch: string;
    commit: string;
    event: string;
    conclusion: string;
    completed_at: string;
    run_id: number;
    attempt: number;
    jobs: CiBundleJob[];
    pins: CiBundlePin[];
}
export interface CiBundle extends CiBundleBody {
    artifact_sha256: string;
}
/** Canonical text of the bundle, with its digest. Refuses a bundle over the document limit. */
export declare function sealBundle(body: CiBundleBody): string;
/**
 * Parses a bundle file. The file must be the canonical form of its own fields, and artifact_sha256 must be the
 * digest of the rest. Any other byte, including white space, makes the bundle invalid.
 */
export declare function readBundle(text: string): CiBundle;
