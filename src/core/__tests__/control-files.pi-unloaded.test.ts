import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { credentialExclusions } from '../control-files';
import { classifyControlPath } from '../../__mocks__/control-file-probes';
import { controlFileVerdict } from '../pi-session/control-file-gate';
import { isPiLoaded } from '../pi-session/pi-loader';
import { TOOL_WRITE } from '../../shared/tool-names';

// A relayed call reaches the gate on a computer where no chat has loaded pi, whose module names pi's bin folder.
describe('the control files before pi is loaded', () => {
  it('loads pi and judges its bin folder', async () => {
    expect(isPiLoaded()).toBe(false);
    const cwd = os.homedir();
    const bin = path.join(os.homedir(), '.pi', 'agent', 'bin', 'tool');
    expect(await classifyControlPath(path.join(cwd, 'a.txt'), cwd)).toBeUndefined();
    expect(isPiLoaded()).toBe(true);
    expect((await classifyControlPath(bin, cwd))?.class).toBe('state');
    await expect(credentialExclusions(cwd, cwd)).resolves.toBeDefined();
    expect(await controlFileVerdict(TOOL_WRITE, { file_path: bin, content: 'x' }, cwd, { mcpReadOnly: false })).toMatchObject({ block: { kind: 'state' } });
  });
});
