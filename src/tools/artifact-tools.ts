/**
 * The artifact tools: artifact_publish, artifact_list and artifact_delete. They belong to the opt-in group `artifact`
 * (OMC_ENABLE_TOOLS=artifact) and publish to a public URL, so publishing needs confirm_public: true.
 */

import { z } from 'zod';
import type { ToolDef } from '../mcp/tool-registry.js';
import { redactTokens } from '../notifications/redact.js';
import { validateWorkingDirectory } from '../lib/worktree-paths.js';
import { deleteArtifact, listArtifacts, publishArtifact, type ArtifactProviders } from './artifact/core.js';
import { capToolText } from './tool-output.js';

const OUTPUT_MAX_BYTES = 24 * 1024;

export interface ArtifactToolDeps {
  readonly providers: ArtifactProviders;
  /** The project root. Defaults to the working directory's project root. */
  readonly root?: string;
}

const publishShape = {
  dir: z.string().describe('Folder to publish, relative to the project root or absolute. A Markdown file as dir is refused.'),
  provider: z.string().describe('Provider: s3, vercel or cloudflare, as configured.'),
  id: z.string().optional().describe('Artifact ID (lowercase letters, digits, hyphens). Reuse it to update.'),
  confirm_public: z.boolean().optional().describe('Must be true: anyone with the link can open the files.'),
};
const publishObject = z.object(publishShape);

const deleteObject = z.object({ id: z.string().describe('ID of the artifact, as listed by artifact_list.') });

function parseWith<T>(schema: z.ZodType<T>, args: unknown): T {
  const parsed = schema.safeParse(args ?? {});
  if (!parsed.success) {
    throw new Error(parsed.error.issues.map((issue) => `${issue.path.join('.') || '(args)'}: ${issue.message}`).join('; '));
  }
  return parsed.data;
}

/** The three artifact tools. Errors come back as isError text with credential-shaped tokens masked. */
export function artifactTools(deps: ArtifactToolDeps): ToolDef[] {
  const root = (): string => deps.root ?? validateWorkingDirectory();
  const run = async (task: () => Promise<string>) => {
    try {
      return { content: [{ type: 'text' as const, text: capToolText(await task(), OUTPUT_MAX_BYTES) }] };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: 'text' as const, text: capToolText(redactTokens(message, { keyShapes: true }), OUTPUT_MAX_BYTES) }],
        isError: true,
      };
    }
  };
  return [
    {
      name: 'artifact_publish',
      description:
        'Publish a folder to a public URL with a provider. Refuses secret files, credential-shaped text, oversized folders and what the provider cannot host. Needs confirm_public true.',
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      schema: publishShape,
      handler: (args) =>
        run(async () => {
          const input = parseWith(publishObject, args);
          return publishArtifact(input, { root: root(), providers: deps.providers });
        }),
    },
    {
      name: 'artifact_list',
      description: 'List the artifacts published from this project: ID, provider, URL and the objects each one holds.',
      annotations: { readOnlyHint: true, openWorldHint: false },
      schema: {},
      handler: () => run(async () => listArtifacts({ root: root(), providers: deps.providers })),
    },
    {
      name: 'artifact_delete',
      description: 'Delete an artifact: the objects its receipt lists, then the receipt. Other data the provider keeps stays.',
      annotations: { destructiveHint: true, openWorldHint: true },
      schema: { id: deleteObject.shape.id },
      handler: (args) =>
        run(async () => {
          const { id } = parseWith(deleteObject, args);
          return deleteArtifact(id, { root: root(), providers: deps.providers });
        }),
    },
  ];
}
