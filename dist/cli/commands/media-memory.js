/**
 * `omc media-memory add <path>` (OMC_MEDIA_MEMORY=1): records a media file in the session media memory, as the Read hook
 * does, and runs the policies of its kind: OCR for an image, probe and transcript for audio, probe for video. With
 * OMC_MEDIA_RECALL=side it also runs the side read for a new version.
 */
import { resolve } from "path";
import { addMediaFile, loadMediaDeps } from "../../../scripts/lib/media-memory.mjs";
import { getOmcRoot, validateWorkingDirectory } from "../../lib/worktree-paths.js";
export function registerMediaMemoryCommand(program) {
    const media = program.command("media-memory").description("Session media memory (needs OMC_MEDIA_MEMORY=1)");
    media
        .command("add <path>")
        .description("Record a media file in the session media memory and print its handle")
        .option("--session <id>", "session id; default CLAUDE_CODE_SESSION_ID, then OMC_SESSION_ID")
        .action(async (path, options) => {
        if (process.env.OMC_MEDIA_MEMORY !== "1") {
            process.stderr.write("media-memory: set OMC_MEDIA_MEMORY=1 to record media\n");
            process.exitCode = 1;
            return;
        }
        const sessionId = options.session?.trim() || process.env.CLAUDE_CODE_SESSION_ID?.trim() || process.env.OMC_SESSION_ID?.trim();
        if (!sessionId) {
            process.stderr.write("media-memory: pass --session <id> or run where CLAUDE_CODE_SESSION_ID is set\n");
            process.exitCode = 1;
            return;
        }
        const side = process.env.OMC_MEDIA_RECALL === "side";
        const result = await addMediaFile({
            omcRoot: getOmcRoot(validateWorkingDirectory()),
            sessionId,
            filePath: resolve(path),
            loadDeps: () => loadMediaDeps(process.env),
            side,
        });
        if (!result.recognized) {
            process.stderr.write(result.refused
                ? `media-memory: ${path} was not recorded: the session is off-record or the secret store cannot be read\n`
                : `media-memory: ${path} is not a supported image, audio or video file\n`);
            process.exitCode = 1;
            return;
        }
        if (!result.policy.ok)
            process.stderr.write(`media-memory: ${result.policy.error}\n`);
        const size = result.rec.width && result.rec.height ? ` ${result.rec.width}x${result.rec.height}` : "";
        process.stdout.write(`media:${result.rec.sha256.slice(0, 8)} ${result.rec.mime}${size}\n`);
        if (result.related?.ok && result.related.handles.length > 0) {
            process.stdout.write(`media-related: ${result.related.handles.join(" ")}\n`);
        }
        else if (result.related && !result.related.ok) {
            process.stderr.write(`media-memory: side read gave no answer (${result.related.reason})\n`);
        }
    });
}
