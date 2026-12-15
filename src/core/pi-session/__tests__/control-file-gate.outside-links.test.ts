import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { controlFileVerdict, type ControlVerdict } from '../control-file-gate';
import { initPiLoader } from '../pi-loader';
import { PI_AGENT_DIR } from '../agent-dir';
import { installFakePlatform } from '../../../__mocks__/fake-platform';
import { platform } from '../../platform-host';
import { subscribeTree } from '../../fsevents-hub';
import { linkIndexFor, nodeTreeWatchers } from '../../link-index';
import { TOOL_BASH, TOOL_POWERSHELL } from '../../../shared/tool-names';
import { gitBashInstall } from './git-bash-fixture';

// the check-time walk's cap scaled down, so a tree of a hundred entries stands for one past 200,000
vi.mock('../../link-index/link-index', async (importOriginal) => ({ ...await importOriginal<typeof import('../../link-index/link-index')>(), MAX_WALKED_ENTRIES: 50 }));

/** Listings of folders at or below `below`, counted. */
const listings = vi.hoisted(() => ({ below: undefined as string | undefined, count: 0 }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: ((folder: string, options: unknown) => {
      const below = listings.below;
      if (below !== undefined && (folder === below || String(folder).startsWith(`${below}${path.sep}`))) listings.count++;
      return (actual.readdir as (p: string, o: unknown) => Promise<unknown>)(folder, options);
    }) as typeof actual.readdir,
  };
});

beforeAll(async () => {
  await initPiLoader();
});

const made: string[] = [];
afterAll(() => {
  for (const folder of made) fs.rmSync(folder, { recursive: true, force: true });
});
afterEach(() => {
  listings.below = undefined;
});

const tmp = (prefix: string): string => {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(folder);
  return folder;
};

const write = (file: string, text = 'x\n'): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const link = (target: string, at: string): void => {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at, 'junction');
};

// the test home's agent folder, with a made-up sign-in in it
write(path.join(PI_AGENT_DIR, 'auth.json'), '{"fake": {"type": "oauth", "refresh": "not-a-token"}}\n');

/** A pnpm subpackage opened alone: its `node_modules` junctions lead into the workspace's store, outside it, of more entries than the cap. */
function subpackage(): { readonly store: string; readonly big: string; readonly small: string; readonly project: string } {
  const store = tmp('dam-cfo-store-');
  const big = path.join(store, 'big@1.0.0', 'node_modules', 'big');
  for (let k = 0; k < 8; k++) for (let j = 0; j < 10; j++) write(path.join(big, `d${k}`, `f${j}.js`));
  const small = path.join(store, 'small@1.0.0', 'node_modules', 'small');
  write(path.join(small, 'index.js'));
  const project = tmp('dam-cfo-proj-');
  write(path.join(project, 'package.json'), '{}\n');
  link(big, path.join(project, 'node_modules', 'big'));
  link(small, path.join(project, 'node_modules', 'small'));
  return { store, big, small, project };
}

const bash = gitBashInstall();
const shell = (command: string, cwd: string, tool = TOOL_BASH): Promise<ControlVerdict> => controlFileVerdict(tool, { command }, cwd, { bash, mcpReadOnly: false });
const blockKind = (verdict: ControlVerdict): string | undefined => (verdict !== undefined && 'reason' in verdict ? verdict.block?.kind ?? 'undecided' : undefined);

describe('a program that follows links in a project whose links lead into a large tree outside it', () => {
  it('keeps the outside tree indexed: later checks walk nothing, and the cap of a walk at check time does not apply', async () => {
    const { store, big, project } = subpackage();
    // where no watch can be opened, the tree is walked at the time of the check and passes the cap
    installFakePlatform();
    const walked = await shell('npx tsc -p .', project);
    expect(blockKind(walked)).toBe('undecided');
    expect(walked !== undefined && 'reason' in walked ? walked.reason : undefined).toContain(fs.realpathSync.native(big));
    installFakePlatform({ treeWatchers: nodeTreeWatchers(() => undefined, { subscribe: subscribeTree }) });
    const tracked = linkIndexFor(platform()).track(project);
    try {
      listings.below = store;
      listings.count = 0;
      expect(await shell('npx tsc -p .', project)).toBeUndefined();
      expect(listings.count).toBeGreaterThan(0);
      listings.count = 0;
      expect(await shell('npx tsc -p .', project)).toBeUndefined();
      expect(await shell('npx eslint .', project)).toBeUndefined();
      expect(listings.count).toBe(0);
    } finally {
      tracked.dispose();
    }
  });

  it('runs ordinary commands that name a folder beside the project larger than the cap, walking it once at most', async () => {
    installFakePlatform({ treeWatchers: nodeTreeWatchers(() => undefined, { subscribe: subscribeTree }) });
    const project = tmp('dam-cfo-proj-');
    write(path.join(project, 'a.txt'));
    const other = tmp('dam-cfo-other-');
    for (let k = 0; k < 8; k++) for (let j = 0; j < 10; j++) write(path.join(other, `d${k}`, `f${j}.js`));
    const beside = `../${path.basename(other)}`;
    const tracked = linkIndexFor(platform()).track(project);
    try {
      listings.below = other;
      listings.count = 0;
      const names: Array<readonly [string, string]> = [
        [`Test-Path ${beside}`, TOOL_POWERSHELL], [`Get-Item ${beside}`, TOOL_POWERSHELL], [`Resolve-Path ${beside}`, TOOL_POWERSHELL],
        [`Get-ChildItem ${beside} -Name`, TOOL_POWERSHELL], [`ls ${beside}`, TOOL_POWERSHELL], [`Copy-Item a.txt ${beside}`, TOOL_POWERSHELL],
        [`cp a.txt ${beside}/`, TOOL_BASH], [`mv a.txt ${beside}/`, TOOL_BASH],
        ...(process.platform === 'win32' ? [[`cmd //c "dir ..\\${path.basename(other)}"`, TOOL_BASH] as const] : []),
      ];
      for (const [command, tool] of names) expect({ command, verdict: await shell(command, project, tool) }).toEqual({ command, verdict: undefined });
      expect(listings.count).toBe(0);
      // a listing that does not recurse lists the folder alone
      expect(await shell(`ls -L ${beside}`, project)).toBeUndefined();
      expect(listings.count).toBe(1);
      // a program it does not know may walk the folder, which is kept from the first such check
      for (const command of [`code ${beside}`, `npm --prefix ${beside} run build`]) expect({ command, verdict: await shell(command, project) }).toEqual({ command, verdict: undefined });
      listings.count = 0;
      expect(await shell(`code ${beside}`, project)).toBeUndefined();
      expect(listings.count).toBe(0);
    } finally {
      tracked.dispose();
    }
  });

  it('blocks a link into a credential inside the kept tree, and follows the tree\'s watch as such a link comes and goes', async () => {
    installFakePlatform({ treeWatchers: nodeTreeWatchers(() => undefined, { subscribe: subscribeTree }) });
    const { big, small, project } = subpackage();
    link(PI_AGENT_DIR, path.join(big, 'd0', 'creds'));
    const tracked = linkIndexFor(platform()).track(project);
    try {
      expect(blockKind(await shell('npx tsc -p .', project))).toBe('credential');
      fs.rmSync(path.join(big, 'd0', 'creds'), { force: true });
      await vi.waitFor(async () => expect(await shell('npx tsc -p .', project)).toBeUndefined(), { timeout: 5000, interval: 50 });
      // made in the kept tree, so only its own watch reports it
      link(PI_AGENT_DIR, path.join(small, 'lib', 'creds'));
      await vi.waitFor(async () => expect(blockKind(await shell('npx tsc -p .', project))).toBe('credential'), { timeout: 5000, interval: 50 });
    } finally {
      tracked.dispose();
    }
  });
});
