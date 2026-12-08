// The project files each design tool opens from its input, which the permission gate judges before the call and the tool alone
// may read (docs/permissions.md "Control files").
import {
  TOOL_DECLARE_TWEAKS,
  TOOL_DESIGN_CHECK,
  TOOL_DESIGN_PARITY,
  TOOL_DESIGN_SCREENSHOT,
  TOOL_EXTRACT_TOKENS,
  TOOL_FINISH_DESIGN,
  TOOL_IMPORT_ASSET,
  TOOL_INVENTORY,
  TOOL_LOAD_DESIGN_SKILL,
  TOOL_MAP_REFERENCE,
  TOOL_OPEN_PREVIEW,
  TOOL_PREVIEW_JOURNEY,
  TOOL_RECORD_DECISION,
  TOOL_REMOVE_DESIGN_FILE,
  TOOL_START_DESIGN,
} from '../../shared/tool-names';
import type { FileConfinement } from '../../platform/file-confinement';
import { citeOf, confinedProjectPath, ProjectFiles } from './citations';
import { inventoryRefs, type InventoryInput } from './inventory';
import type { DesignToolName } from './rule-set';
import { extractTokensFiles, type ExtractTokensInput } from './tokens';

/** A design tool other than ImportAsset, whose one `path` or `file` is judged as Read judges it. */
export type ProjectReadingDesignTool = Exclude<DesignToolName, typeof TOOL_IMPORT_ASSET>;

type ProjectReads = (input: Record<string, unknown>) => readonly string[];

const NONE: ProjectReads = () => [];

// The tools reading NONE open only their own design folder, the design state folders, the packed skills or a URL.
const PROJECT_READS: Readonly<Record<ProjectReadingDesignTool, ProjectReads>> = {
  [TOOL_INVENTORY]: (input) => inventoryRefs(input as unknown as InventoryInput).flatMap(({ ref, withLine }) => citeOf(ref, withLine)?.file ?? []),
  [TOOL_EXTRACT_TOKENS]: (input) => extractTokensFiles(input as unknown as ExtractTokensInput),
  [TOOL_RECORD_DECISION]: NONE,
  [TOOL_DESIGN_CHECK]: NONE,
  [TOOL_FINISH_DESIGN]: NONE,
  [TOOL_LOAD_DESIGN_SKILL]: NONE,
  [TOOL_MAP_REFERENCE]: NONE,
  [TOOL_REMOVE_DESIGN_FILE]: NONE,
  [TOOL_DESIGN_SCREENSHOT]: NONE,
  [TOOL_PREVIEW_JOURNEY]: NONE,
  [TOOL_DECLARE_TWEAKS]: NONE,
  [TOOL_OPEN_PREVIEW]: NONE,
  [TOOL_START_DESIGN]: NONE,
  [TOOL_DESIGN_PARITY]: NONE,
};

/** The paths below working folder `cwd` that design tool `name` may open for `input`, each once (`confinedProjectPath`). */
export function designToolProjectPaths(name: ProjectReadingDesignTool, input: Record<string, unknown>, cwd: string): string[] {
  return [...new Set(PROJECT_READS[name](input).flatMap((file) => confinedProjectPath(file, cwd) ?? []))];
}

/** The project files design tool `name` reads for `input`: only the ones `designToolProjectPaths` names. */
export function designToolFiles(name: ProjectReadingDesignTool, input: Record<string, unknown>, cwd: string, confinement: FileConfinement): ProjectFiles {
  return new ProjectFiles(cwd, confinement, designToolProjectPaths(name, input, cwd));
}
