import { join } from 'node:path';
import type { PiCodingAgentModule } from './pi-loader';

/** pi's `getBinDir` (`dist/config.js`), which its package does not export: the folder both shell tools put first on PATH. */
export function piBinDir(pi: Pick<PiCodingAgentModule, 'getAgentDir'>): string {
  return join(pi.getAgentDir(), 'bin');
}
