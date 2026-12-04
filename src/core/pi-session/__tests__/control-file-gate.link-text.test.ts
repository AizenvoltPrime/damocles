import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { controlFileVerdict, type ControlVerdict } from '../control-file-gate';
import { initPiLoader } from '../pi-loader';
import { PI_AGENT_DIR } from '../agent-dir';
import { TOOL_BASH } from '../../../shared/tool-names';
import { gitBashInstall } from './git-bash-fixture';

/** Links whose text the index reports as given here, by path, as a POSIX system's readlink would answer it. */
const reported = vi.hoisted(() => new Map<string, { readonly target: string; readonly climbs: boolean }>());

vi.mock('../../link-index', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../link-index')>();
  class ReportedReads extends actual.LinkReads {
    override linksBelow(...args: Parameters<typeof actual.LinkReads.prototype.linksBelow>): ReturnType<typeof actual.LinkReads.prototype.linksBelow> {
      return super.linksBelow(...args)?.map((link) => ({ ...link, ...reported.get(link.path) }));
    }

    override now(...args: Parameters<typeof actual.LinkReads.prototype.now>): ReturnType<typeof actual.LinkReads.prototype.now> {
      const read = super.now(...args);
      return read && { ...read, ...reported.get(read.path) };
    }
  }
  return { ...actual, LinkReads: ReportedReads };
});

beforeAll(async () => {
  await initPiLoader();
});

const made: string[] = [];
afterAll(() => {
  for (const folder of made) fs.rmSync(folder, { recursive: true, force: true });
});

const bash = gitBashInstall();
const blockKind = (verdict: ControlVerdict): string | undefined => (verdict !== undefined && 'reason' in verdict ? verdict.block?.kind ?? 'undecided' : undefined);

fs.mkdirSync(PI_AGENT_DIR, { recursive: true });
fs.writeFileSync(path.join(PI_AGENT_DIR, 'auth.json'), '{"fake": {"type": "oauth", "refresh": "not-a-token"}}\n');

describe('a link whose text climbs after a name', () => {
  it('is judged where the system leads it, not where its text collapses to', async () => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-cflt-')));
    made.push(root);
    fs.writeFileSync(path.join(root, 'a.txt'), 'plain\n');
    const evil = path.join(root, 'evil');
    fs.symlinkSync(PI_AGENT_DIR, evil, 'junction');
    // `l/../agent` with `l` a link elsewhere: its text collapses to a folder inside the walked one
    reported.set(evil, { target: path.join(root, 'agent'), climbs: true });
    expect(blockKind(await controlFileVerdict(TOOL_BASH, { command: 'grep -R oauth .' }, root, { bash, mcpReadOnly: false }))).toBe('credential');
    // text that climbs only before its names collapses as the system walks it, so it adds nothing below the walked folder
    reported.set(evil, { target: path.join(root, 'agent'), climbs: false });
    expect(await controlFileVerdict(TOOL_BASH, { command: 'grep -R oauth .' }, root, { bash, mcpReadOnly: false })).toBeUndefined();
    reported.clear();
  });
});
