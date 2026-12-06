// The artifact tools' names and Tools-panel rows: a leaf of names only, which deferred-tools.ts and the catalog import.
import type { ToolCatalogEntry } from '../../../shared/types/tools';
import { TOOL_ARTIFACT_SCREENSHOT, TOOL_IMPORT_ASSET, TOOL_OPEN_ARTIFACT } from '../../../shared/tool-names';

export const ARTIFACT_PI_TOOL_NAMES: readonly string[] = [TOOL_ARTIFACT_SCREENSHOT, TOOL_OPEN_ARTIFACT];

/** The artifacts deferred group: the artifact tools and ImportAsset, which outside a design chat copies into an artifact. */
export const ARTIFACT_GROUP_TOOL_NAMES: readonly string[] = [...ARTIFACT_PI_TOOL_NAMES, TOOL_IMPORT_ASSET];

export const ARTIFACT_TOOL_CATALOG: readonly ToolCatalogEntry[] = [
  { name: TOOL_ARTIFACT_SCREENSHOT, label: 'ArtifactScreenshot', description: 'Screenshot an artifact page at chosen widths.', group: 'artifacts', toggleable: true },
  { name: TOOL_OPEN_ARTIFACT, label: 'OpenArtifact', description: 'Open an artifact in a tab beside the chat.', group: 'artifacts', toggleable: true },
];

/** ImportAsset's Tools-panel row outside a design chat, in place of its design row; kept out of the catalog, whose names are unique. */
export const ARTIFACT_IMPORT_ASSET_ROW: ToolCatalogEntry = {
  name: TOOL_IMPORT_ASSET, label: 'ImportAsset', description: 'Copy a font, image or library into an artifact from the project, another file or an https URL.', group: 'artifacts', toggleable: true,
};
