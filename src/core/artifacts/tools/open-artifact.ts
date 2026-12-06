// OpenArtifact: an artifact the chat may open, in its tab beside the chat, through the same open as the chat's first write.
import { Type, type TString } from 'typebox';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { PiCodingAgentModule } from '../../pi-session/pi-loader';
import type { OpenArtifactDetails } from '../../../shared/artifact-check';
import { englishText } from '../../../shared/localized-text';
import { TOOL_OPEN_ARTIFACT } from '../../../shared/tool-names';
import type { ArtifactInfo } from '../../../shared/types/artifacts';
import type { SessionArtifacts } from '../session-artifacts';
import { artifactIdOf } from '../artifact-paths';

/** The chat's artifacts, which every call checks the chat may open. */
export interface ArtifactToolDeps {
  readonly artifacts: Pick<SessionArtifacts, 'info' | 'openTab'>;
  /** The chat's working folder, which a relative path resolves against. */
  readonly cwd: () => string;
}

export const artifactParameter: TString = Type.String({
  minLength: 1,
  maxLength: 4096,
  description: 'The artifact: its index.html path as the artifacts list shows it, its folder, or its id <chat id>.<name>.',
});

/** The artifact `named` names, with its title; throws a sentence the model reads when the chat may not open it or it is gone. */
export async function namedArtifact(deps: ArtifactToolDeps, named: string): Promise<{ readonly artifactId: string; readonly info: ArtifactInfo }> {
  const artifactId = artifactIdOf(named, deps.cwd());
  const info = artifactId === undefined ? undefined : await deps.artifacts.info(artifactId);
  if (artifactId === undefined || !info) throw new Error(`${JSON.stringify(named)} is not an artifact this chat may open, or its index.html is gone. Name one from the artifacts list.`);
  return { artifactId, info };
}

const schema = Type.Object({ artifact: artifactParameter }, { additionalProperties: false });

export function createOpenArtifactTool(pi: PiCodingAgentModule, deps: ArtifactToolDeps): ToolDefinition {
  return pi.defineTool<typeof schema, OpenArtifactDetails>({
    name: TOOL_OPEN_ARTIFACT,
    label: 'Open artifact',
    description: 'Open an artifact in a tab beside this chat, or show its tab when it is open already. Use it to show the user a page you did not just write; the tab opens by itself at your first write of a new page.',
    parameters: schema,
    execute: async (_toolCallId, params) => {
      const { artifactId, info } = await namedArtifact(deps, params.artifact);
      const refused = await deps.artifacts.openTab(artifactId);
      if (refused) throw new Error(englishText(refused));
      const details: OpenArtifactDetails = { artifactId, title: info.title };
      return { content: [{ type: 'text', text: `Opened ${JSON.stringify(info.title)} in a tab beside the chat.` }], details };
    },
  });
}
