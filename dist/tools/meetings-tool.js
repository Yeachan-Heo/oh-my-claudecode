/**
 * MCP tool `meetings`: adds a spoken line to a meeting transcript, reports its state, stops it, or returns its notes.
 * Registered only when OMC_MEETINGS=1 and the `meetings` group is enabled (OMC_ENABLE_TOOLS). Recording itself runs in
 * `omc meet transcript start <id>`; the tool does not start the loop.
 */
import { existsSync, readFileSync } from 'fs';
import { z } from 'zod';
import { frameUntrusted } from './tool-output.js';
import { appendUtterance, isEnded, markEnded, notesPath, readUtterances } from '../meetings/transcript.js';
const meetingsSchema = {
    action: z.enum(['add', 'status', 'stop', 'notes']).describe('add: one spoken line; status: line count and state; stop: end the meeting; notes: the notes so far'),
    id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).describe('Meeting id: letters, digits, "-" or "_"'),
    speaker: z.string().optional().describe('Who said the line (add only)'),
    text: z.string().optional().describe('What was said (add only)'),
};
const schemaObject = z.object(meetingsSchema);
const text = (value, isError = false) => ({ content: [{ type: 'text', text: value }], isError });
export const meetingsTool = {
    name: 'meetings',
    description: 'Meeting transcript. add: append one spoken line (speaker, text). status: lines and whether the meeting ended. stop: end the meeting. notes: the notes so far. Recording runs in `omc meet transcript start <id>`.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    schema: meetingsSchema,
    handler: async (args) => {
        const parsed = schemaObject.safeParse(args ?? {});
        if (!parsed.success)
            return text(`meetings: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`, true);
        const input = parsed.data;
        try {
            switch (input.action) {
                case 'add': {
                    if (input.speaker === undefined || input.text === undefined)
                        return text('meetings add needs speaker and text', true);
                    appendUtterance(input.id, input.speaker, input.text);
                    return text('added');
                }
                case 'status':
                    return text(JSON.stringify({ utterances: readUtterances(input.id).length, ended: isEnded(input.id) }));
                case 'stop':
                    markEnded(input.id);
                    return text('stopped');
                case 'notes': {
                    const path = notesPath(input.id);
                    if (!existsSync(path))
                        return text('no notes yet');
                    return text(frameUntrusted(readFileSync(path, 'utf8'), { tool: 'meetings', source: 'notes' }));
                }
            }
        }
        catch (error) {
            return text(error instanceof Error ? error.message : String(error), true);
        }
    },
};
export const meetingsTools = [meetingsTool];
