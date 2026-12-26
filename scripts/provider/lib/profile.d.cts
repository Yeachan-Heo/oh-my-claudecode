// Types of the parts of lib/profile.cjs that the TypeScript feature panel reads (src/features/feature-panel/needs.ts).

// The provider profiles file as it is on disk: the profiles by name, and the name of the default one.
export interface ProfilesDocument {
  defaultProfile?: unknown;
  profiles: Record<string, unknown>;
}

// The provider profiles file that OMC_PROVIDER_PROFILES_FILE names, or the default path. Reads no file.
export function profilesFilePath(env: Record<string, string | undefined>): string;

// The parsed profiles file, or null when it does not exist. Throws a ProfileError when the file is not valid JSONC.
export function readDocument(file: string): ProfilesDocument | null;
