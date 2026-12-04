import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { controlFileVerdict, type ControlVerdict } from '../control-file-gate';
import { initPiLoader } from '../pi-loader';
import { PI_AGENT_DIR } from '../agent-dir';
import { installIndexedPlatform } from '../../../__mocks__/indexed-platform';
import { TOOL_BASH } from '../../../shared/tool-names';
import { gitBashInstall } from './git-bash-fixture';

/** How many times each path was read as a link. */
const reads = vi.hoisted(() => new Map<string, number>());

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readlink: ((p: string, options: unknown) => {
      reads.set(String(p), (reads.get(String(p)) ?? 0) + 1);
      return (actual.readlink as (p: string, o: unknown) => Promise<unknown>)(p, options);
    }) as typeof actual.readlink,
  };
});

beforeAll(async () => {
  await initPiLoader();
});

const made: string[] = [];
afterAll(() => {
  for (const folder of made) fs.rmSync(folder, { recursive: true, force: true });
});

const write = (file: string, text = '{"a": 1}\n'): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

write(path.join(PI_AGENT_DIR, 'auth.json'), '{"fake": {"type": "oauth", "refresh": "not-a-token"}}\n');

/** A project whose `store/a*` and `store/b*` package folders each hold a junction to the next package, as pnpm's store does. */
function store(): { root: string; links: string[] } {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-cflr-')));
  made.push(root);
  const names = [...Array.from({ length: 5 }, (_, k) => `a${k}`), ...Array.from({ length: 5 }, (_, k) => `b${k}`)];
  for (const name of names) fs.mkdirSync(path.join(root, 'store', name), { recursive: true });
  const links = names.map((name, k) => {
    const at = path.join(root, 'store', name, 'next');
    fs.symlinkSync(path.join(root, 'store', names[(k + 1) % names.length]!), at, 'junction');
    return at;
  });
  return { root, links };
}

const bash = gitBashInstall();
const shell = (command: string, cwd: string): Promise<ControlVerdict> => controlFileVerdict(TOOL_BASH, { command }, cwd, { bash, mcpReadOnly: false });
const blockKind = (verdict: ControlVerdict): string | undefined => (verdict !== undefined && 'reason' in verdict ? verdict.block?.kind ?? 'undecided' : undefined);

describe.runIf(process.platform === 'win32')('the links of an indexed folder a decision reads again (win32)', () => {
  it('reads each link once a decision, and only those the command may reach', async () => {
    const { root, links } = store();
    const platform = await installIndexedPlatform([root]);
    try {
      for (const command of ['node build.js "$OUT"', 'rg -L foo store/a*', 'npx tsc -p "$P"']) {
        reads.clear();
        expect({ command, verdict: await shell(command, root) }).toEqual({ command, verdict: undefined });
        expect({ command, most: Math.max(...links.map((at) => reads.get(at) ?? 0)) }).toEqual({ command, most: 1 });
      }
      // a pattern names the links below the folders it matches, and a reader goes no deeper than it
      reads.clear();
      expect(await shell('cat store/a*/next/x', root)).toBeUndefined();
      expect(links.filter((at) => reads.has(at)).map((at) => path.basename(path.dirname(at)))).toEqual(['a0', 'a1', 'a2', 'a3', 'a4']);
    } finally {
      platform.dispose();
    }
  });

  it('judges where a link the index holds leads now, for a word the check cannot spell out', async () => {
    const { root, links } = store();
    // a watch that reports nothing, as none reports a junction retargeted in place
    const platform = await installIndexedPlatform([root], { treeWatchers: { watchTree: () => ({ ready: Promise.resolve(), dispose: () => undefined }) } });
    try {
      expect(await shell('node build.js "$OUT"', root)).toBeUndefined();
      fs.rmSync(links[3]!, { force: true });
      fs.symlinkSync(PI_AGENT_DIR, links[3]!, 'junction');
      expect(blockKind(await shell('node build.js "$OUT"', root))).toBe('undecided');
    } finally {
      platform.dispose();
    }
  });
});
