import { CONTROL_FILE_BLOCK_DETAIL_KEY } from '@shared/types/session';
import type { ControlFileBlock } from '@shared/types/permissions';
import { parseControlFileBlock } from '@shared/control-file-block';

/** The gate's reason a call on a control file was blocked, from the call's result metadata; undefined when it carries none. */
export function controlFileBlockOf(metadata: Record<string, unknown> | undefined): ControlFileBlock | undefined {
  return parseControlFileBlock(metadata?.[CONTROL_FILE_BLOCK_DETAIL_KEY]);
}
