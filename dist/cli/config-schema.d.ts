/**
 * `omc config --add-schema`: adds the `$schema` key that points editors at the OMC config schema.
 *
 * OMC does not read `$schema`; the key only tells the editor which schema to use. The edit goes through
 * jsonc-parser so comments and other keys survive, and the file is replaced atomically. A symlinked config
 * file is written through, so the link stays.
 */
export declare const CONFIG_SCHEMA_URL = "https://raw.githubusercontent.com/Yeachan-Heo/oh-my-claudecode/main/docs/schemas/omc.schema.json";
/**
 * Adds `$schema` to the user config, or to the project config with `project`. A missing file is created with only
 * `$schema`. An existing `$schema` is left alone. A file that is not a JSONC object is not written.
 * Returns the file written (the symlink target when the config is a link) and whether it changed.
 */
export declare function addConfigSchema(options: {
    project: boolean;
    cwd: string;
}): {
    file: string;
    changed: boolean;
};
