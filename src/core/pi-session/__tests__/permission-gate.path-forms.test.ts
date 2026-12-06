import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import type { ToolCallEvent } from '@earendil-works/pi-coding-agent';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// The QueryDosDeviceW answer for a drive a test maps, by name (`Q:`); any other asks Windows.
const dosDevices = vi.hoisted(() => new Map<string, string>());
vi.mock('../../dos-devices', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../dos-devices')>();
  return {
    queryDosDevice: (name: string): string | undefined => dosDevices.get(name) ?? actual.queryDosDevice(name),
    queryDosDeviceLater: async (name: string): Promise<string | undefined> => dosDevices.get(name) ?? actual.queryDosDeviceLater(name),
  };
});
// This computer as the tests name it, asking Windows nothing: its host name plus a NetBIOS and a DNS name, a hosts file, and a share
// table of its admin shares and one share a user made of the temp folder, or one it cannot read.
const computer = vi.hoisted(() => ({ extraNames: [] as string[], hosts: '', shares: new Map<string, string>(), unreadable: false, asked: [] as string[] }));
vi.mock('../../mapped-drives', (importOriginal) => import('../../../__mocks__/mapped-drives').then((mock) => mock.withComputer(importOriginal, {
  facts: () => ({ names: [os.hostname(), ...computer.extraNames], hostsFile: computer.hosts }),
  shareFolder: (name) => {
    computer.asked.push(name);
    const folder = computer.shares.get(name.toUpperCase());
    return computer.unreadable ? { failed: `NetShareGetInfo(${name}) failed with error 5` } : folder === undefined ? { missing: true } : { folder };
  },
})));
import { queryDosDevice } from '../../dos-devices';
import { runPermissionGate, type GatePermissionContext, type PreToolUseHookGate } from '../permission-gate';
import { getPiCodingAgent, initPiLoader } from '../pi-loader';
import { DAMOCLES_ARTIFACTS_DIR } from '../../paths';
import { designFolderOf } from '../../design/design-paths';
import { POLICY_BLOCK_MARKER } from '../../../shared/types/constants';
import { PermissionHandler, type PermissionResult } from '../../permission-handler';
import { createFakePlatform } from '../../../__mocks__/fake-platform';
import { ShellCancelStore } from '../tools/shell-cancel-registry';
import type { ChatMachine } from '../proven-shell';
import { WORKTREE_ISOLATION_REASON, type WorktreeIsolation } from '../worktree-isolation';

beforeAll(async () => {
  await initPiLoader();
});

const CHAT = '0190a0b1-0000-7000-8000-000000000401';
const DESIGN_FOLDER = designFolderOf('0190a0b1-0000-7000-8000-000000000402.forms-abcd1234');
const ARTIFACT_FOLDER = path.join(DAMOCLES_ARTIFACTS_DIR, CHAT, 'dashboard');
// another chat's artifact with no meta.json, which no chat but its own may write
const OTHER_CHAT_ARTIFACT = path.join(DAMOCLES_ARTIFACTS_DIR, '0190a0b1-0000-7000-8000-000000000403', 'notes');
const PROJECT = fs.mkdtempSync(path.join(os.tmpdir(), 'forms-project-'));
const WORKTREE = fs.mkdtempSync(path.join(os.tmpdir(), 'forms-worktree-'));
for (const folder of [path.join(DESIGN_FOLDER, 'screens'), ARTIFACT_FOLDER, OTHER_CHAT_ARTIFACT]) fs.mkdirSync(folder, { recursive: true });
afterAll(() => {
  for (const folder of [PROJECT, WORKTREE, DESIGN_FOLDER, path.dirname(ARTIFACT_FOLDER), path.dirname(OTHER_CHAT_ARTIFACT)]) fs.rmSync(folder, { recursive: true, force: true });
});

const ISOLATION: WorktreeIsolation = { workingFolder: WORKTREE, projectPath: PROJECT, repositoryRoot: PROJECT, otherWorktrees: [], homeDir: os.homedir(), environment: {} };
const MACHINE: ChatMachine = { platform: process.platform, allowedNetworkHosts: () => Promise.resolve(new Set()) };
const MAPPED_DRIVE = 'Q:';
const SHARE_MAPPED_DRIVE = 'P:';
const UNPLACED_MAPPED_DRIVE = 'O:';
const USER_SHARE = 'FormsTemp';
const NETBIOS_NAME = 'FORMS-NB';
const DNS_NAME = 'forms-pc.corp.example';
const HOSTS_ALIAS = 'forms-alias.test';
const REMOTE_HOSTS_NAME = 'forms-remote.test';
const MIXED_HOSTS_NAME = 'forms-mixed.test';
const AMBIGUOUS_HOST_REASON = 'names a host that may be this computer or another';
const TEMP = fs.realpathSync.native(os.tmpdir());
const UNPLACED_SHARE_REASON = 'names a share of this computer no drive path places';

function ev(toolName: string, input: Record<string, unknown>): ToolCallEvent {
  return { type: 'tool_call', toolName, toolCallId: 'forms', input } as unknown as ToolCallEvent;
}

function hookAllow(): PreToolUseHookGate {
  return { run: async () => ({ decision: 'allow', finalInput: {}, mutated: false, anyFailed: false, systemMessages: [] }), onDecision: vi.fn(), notify: vi.fn(), stashContext: vi.fn() };
}

type Mode = 'default mode' | 'YOLO' | "a PreToolUse hook's allow";
const MODES: readonly Mode[] = ['default mode', 'YOLO', "a PreToolUse hook's allow"];

/** A chat working in WORKTREE that writes artifacts; the user answers every prompt with Allow. */
function chat(mode: Mode) {
  const handler = new PermissionHandler(createFakePlatform(), getPiCodingAgent);
  handler.setCwd(WORKTREE);
  handler.setWorkspacePath(WORKTREE);
  handler.setDangerouslySkipPermissions(mode === 'YOLO');
  const canUseTool = vi.spyOn(handler, 'canUseTool').mockImplementation(async () => ({ behavior: 'allow', updatedInput: {} }) as PermissionResult);
  const gate: GatePermissionContext = {
    permissionHandler: handler,
    isPlanMode: () => false,
    shellCancel: new ShellCancelStore().forContext(() => undefined),
    artifactScope: () => ({ chatId: CHAT, projectKey: WORKTREE.toLowerCase() }),
    worktreeIsolation: () => ISOLATION,
    machine: MACHINE,
  };
  const run = (target: string) => runPermissionGate(ev('write', { path: target, content: 'x' }), gate, undefined, null, mode === "a PreToolUse hook's allow" ? hookAllow() : undefined);
  return { run, canUseTool };
}

/** `file`, an absolute path in an existing folder, with its folder's links and 8.3 names resolved. */
const longOf = (file: string): string => path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file));
// The test home and temp folder sit in the system temp folder, spelled with an 8.3 name where the user name is long, as on a Windows runner.
const HAS_SHORT_NAME = process.platform === 'win32' && longOf(path.join(PROJECT, 'a.ts')) !== path.join(PROJECT, 'a.ts');

/** Every spelling of `file`, an absolute drive path in an existing folder, that opens the same file on this computer, 8.3 names aside. */
function formsOf(file: string): ReadonlyArray<readonly [string, string]> {
  const long = longOf(file);
  const folder = path.dirname(long);
  const drive = long.slice(0, 1);
  const rest = long.slice(2);
  let separators = 0;
  const mixed = (folder.toUpperCase() + long.slice(folder.length)).replace(/\\/g, () => (separators++ % 2 === 0 ? '/' : '\\'));
  const inTemp = long.toLowerCase().startsWith(`${TEMP.toLowerCase()}\\`) ? long.slice(TEMP.length) : undefined;
  const userShareForms: ReadonlyArray<readonly [string, string]> = inTemp === undefined ? [] : [
    ['a share a user made, named by localhost', `\\\\localhost\\${USER_SHARE}${inTemp}`],
    ['a share a user made, its name in another case, named by the NetBIOS name', `\\\\${NETBIOS_NAME}\\${USER_SHARE.toLowerCase()}${inTemp}`],
    ['a \\\\.\\UNC share a user made', `\\\\.\\UNC\\127.0.0.1\\${USER_SHARE}${inTemp}`],
    ['a drive letter mapped onto a share a user made', `${SHARE_MAPPED_DRIVE}${inTemp}`],
  ];
  return [
    ['the drive path', long],
    ['mixed separators and case', mixed],
    ['a loopback admin share', `\\\\localhost\\${drive}$${rest}`],
    ['an admin share named by this computer\'s host name', `\\\\${os.hostname()}\\${drive}$${rest}`],
    ['a 127.0.0.1 admin share in lower case', `\\\\127.0.0.1\\${drive.toLowerCase()}$${rest}`],
    ['an admin share on another loopback address', `\\\\127.0.0.2\\${drive}$${rest}`],
    ['a \\\\?\\UNC loopback admin share', `\\\\?\\UNC\\localhost\\${drive}$${rest}`],
    ['a \\\\?\\ drive device path', `\\\\?\\${long}`],
    ['a \\\\.\\ drive device path', `\\\\.\\${long}`],
    ['a \\\\.\\ drive device path with a trailing dot Win32 drops', `\\\\.\\${long}.`],
    ['a volume\'s GLOBALROOT device path', `\\\\?\\GLOBALROOT${queryDosDevice(drive.toUpperCase() + ':')}${rest}`],
    ['a volume\'s \\\\.\\GLOBALROOT device path with a trailing dot Win32 drops', `\\\\.\\GLOBALROOT${queryDosDevice(drive.toUpperCase() + ':')}${rest}.`],
    ['a drive letter mapped onto the loopback admin share', `${MAPPED_DRIVE}${rest}`],
    ['an admin share named by a NetBIOS name other than the host name', `\\\\${NETBIOS_NAME}\\${drive}$${rest}`],
    ['an admin share named by the fully qualified DNS name', `\\\\${DNS_NAME.toUpperCase()}\\${drive}$${rest}`],
    ['an admin share named by a hosts-file name for 127.0.0.1', `\\\\${HOSTS_ALIAS}\\${drive}$${rest}`],
    ['an admin share on ::ffff:127.0.0.1', `\\\\::ffff:127.0.0.1\\${drive}$${rest}`],
    ['an admin share on ::ffff:127.0.0.1 spelled as an ipv6-literal.net name', `\\\\--ffff-7f00-1.ipv6-literal.net\\${drive}$${rest}`],
    ...userShareForms,
  ];
}

// Spellings of `file` on another host or a share of this computer no drive path places; the rules judge neither.
function unplacedForms(file: string): ReadonlyArray<readonly [string, string]> {
  const rest = longOf(file).slice(2);
  return [
    ['a share this computer does not have', `\\\\localhost\\NoSuchShare${rest}`],
    ['IPC$, which shares no folder', `\\\\${NETBIOS_NAME}\\IPC$${rest}`],
    ['a \\\\?\\UNC share this computer does not have', `\\\\?\\UNC\\${HOSTS_ALIAS}\\NoSuchShare${rest}`],
    ['a drive letter mapped onto a share this computer does not have', `${UNPLACED_MAPPED_DRIVE}${rest}`],
  ];
}

// The registry leaves a write tool's target in the designs and artifacts folders to the write rules, which refuse these.
const RULES = [
  { rule: 'one writer per design file (D65)', refused: () => path.join(DESIGN_FOLDER, 'screens', 'notes.txt'), allowed: () => path.join(DESIGN_FOLDER, 'design.md'), reason: 'is in the designs folder' },
  { rule: 'one writer per artifact file (D102)', refused: () => path.join(OTHER_CHAT_ARTIFACT, 'index.html'), allowed: () => path.join(ARTIFACT_FOLDER, 'index.html'), reason: 'is in another chat\'s artifact folder' },
  { rule: 'worktree isolation (D62)', refused: () => path.join(PROJECT, 'a.ts'), allowed: () => path.join(WORKTREE, 'a.ts'), reason: WORKTREE_ISOLATION_REASON },
] as const;

describe.runIf(process.platform === 'win32')('the write rules judge every Win32 spelling of a file as the file it opens', () => {
  beforeAll(() => {
    dosDevices.set(MAPPED_DRIVE, `\\Device\\LanmanRedirector\\;Q:0000000000001234\\localhost\\${TEMP.slice(0, 1)}$`);
    dosDevices.set(SHARE_MAPPED_DRIVE, `\\Device\\LanmanRedirector\\;P:0000000000001234\\localhost\\${USER_SHARE}`);
    dosDevices.set(UNPLACED_MAPPED_DRIVE, `\\Device\\LanmanRedirector\\;O:0000000000001234\\localhost\\NoSuchShare`);
    computer.extraNames.push(NETBIOS_NAME, DNS_NAME);
    computer.hosts = `# a comment\r\n127.0.0.1 ${HOSTS_ALIAS}\r\n::1 ${HOSTS_ALIAS}\r\n10.255.255.1 ${REMOTE_HOSTS_NAME}\r\n127.0.0.1 ${MIXED_HOSTS_NAME}\r\n10.255.255.2 ${MIXED_HOSTS_NAME}\r\n`;
    for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') computer.shares.set(`${letter}$`, `${letter}:\\`);
    computer.shares.set(USER_SHARE.toUpperCase(), TEMP);
  });
  afterAll(() => {
    dosDevices.clear();
    computer.extraNames.length = 0;
    computer.shares.clear();
  });

  for (const { rule, refused, allowed, reason } of RULES) {
    for (const mode of MODES) {
      it(`${rule} refuses a protected file in every spelling under ${mode}, asking nothing`, async () => {
        const passed: string[] = [];
        for (const [form, target] of formsOf(refused())) {
          const { run, canUseTool } = chat(mode);
          const result = await run(target);
          const refusedByRule = result?.block === true && (result.reason ?? '').includes(POLICY_BLOCK_MARKER) && (result.reason ?? '').includes(reason);
          if (!refusedByRule || canUseTool.mock.calls.length > 0) passed.push(form);
        }
        expect(passed).toEqual([]);
      });

      it(`${rule} lets a write it allows through in every spelling under ${mode}`, async () => {
        const blocked: string[] = [];
        for (const [form, target] of formsOf(allowed())) {
          const { run } = chat(mode);
          if ((await run(target)) !== undefined) blocked.push(form);
        }
        expect(blocked).toEqual([]);
      });

      it.runIf(HAS_SHORT_NAME)(`${rule} judges an 8.3 short name as the file it opens under ${mode}`, async () => {
        const protectedFile = chat(mode);
        const result = await protectedFile.run(refused());
        expect(result?.reason).toContain(reason);
        expect(protectedFile.canUseTool).not.toHaveBeenCalled();
        expect(await chat(mode).run(allowed())).toBeUndefined();
      });
    }
  }

  // a volume's own device names, which name no drive letter or host the rules could judge the file by
  const volumeForms = (file: string): ReadonlyArray<readonly [string, string]> => {
    const long = longOf(file);
    const drive = long.slice(0, 2);
    const volume = execFileSync('mountvol', [`${drive}\\`, '/L'], { encoding: 'utf8' }).trim();
    return [
      ['a volume GUID path', `${volume}${long.slice(3)}`],
      ['a GLOBALROOT device path of a volume no drive letter shows', `\\\\?\\GLOBALROOT\\Device\\NoSuchVolume${long.slice(2)}`],
    ];
  };

  for (const mode of MODES) {
    it(`refuses a write spelled as a device path no rule can place under ${mode}, asking nothing, wherever it leads`, async () => {
      const passed: string[] = [];
      for (const file of [path.join(OTHER_CHAT_ARTIFACT, 'index.html'), path.join(WORKTREE, 'a.ts')]) {
        for (const [form, target] of volumeForms(file)) {
          const { run, canUseTool } = chat(mode);
          const result = await run(target);
          if (result?.block !== true || !(result.reason ?? '').includes('is a device path that names no drive or host') || canUseTool.mock.calls.length > 0) passed.push(`${form} of ${file}`);
        }
      }
      expect(passed).toEqual([]);
    });

    it(`refuses a write to a share of this computer no drive path places under ${mode}, asking nothing, protected or not`, async () => {
      const passed: string[] = [];
      for (const entry of RULES) {
        for (const file of [entry.refused(), entry.allowed()]) {
          for (const [form, target] of unplacedForms(file)) {
            const { run, canUseTool } = chat(mode);
            const result = await run(target);
            if (result?.block !== true || !(result.reason ?? '').includes(UNPLACED_SHARE_REASON) || canUseTool.mock.calls.length > 0) passed.push(`${form} of ${file}`);
          }
        }
      }
      expect(passed).toEqual([]);
    });

    it(`refuses a share while the share table cannot be read under ${mode}, an admin share too, which a share a user made of its name would send elsewhere`, async () => {
      computer.unreadable = true;
      try {
        const wrong: string[] = [];
        for (const entry of RULES) {
          const adminShare = (file: string): string => `\\\\localhost\\${file.slice(0, 1)}$${longOf(file).slice(2)}`;
          const userShare = `\\\\${HOSTS_ALIAS}\\${USER_SHARE}${longOf(entry.allowed()).slice(2)}`;
          for (const target of [userShare, adminShare(entry.refused()), adminShare(entry.allowed())]) {
            const unplaced = chat(mode);
            const result = await unplaced.run(target);
            if (result?.block !== true || !(result.reason ?? '').includes(UNPLACED_SHARE_REASON) || unplaced.canUseTool.mock.calls.length > 0) wrong.push(target);
          }
        }
        expect(wrong).toEqual([]);
      } finally {
        computer.unreadable = false;
      }
    });

    it(`refuses a write to a host that may be this computer or another under ${mode}, asking nothing, protected or not`, async () => {
      const passed: string[] = [];
      for (const entry of RULES) {
        for (const file of [entry.refused(), entry.allowed()]) {
          const rest = longOf(file).slice(2);
          for (const target of [`\\\\${MIXED_HOSTS_NAME}\\${file.slice(0, 1)}$${rest}`, `\\\\?\\UNC\\${MIXED_HOSTS_NAME.toUpperCase()}\\${USER_SHARE}${rest}`, `\\\\${os.hostname()}.forms-domain.example\\${file.slice(0, 1)}$${rest}`]) {
            const { run, canUseTool } = chat(mode);
            const result = await run(target);
            if (result?.block !== true || !(result.reason ?? '').includes(AMBIGUOUS_HOST_REASON) || canUseTool.mock.calls.length > 0) passed.push(target);
          }
        }
      }
      expect(passed).toEqual([]);
    });

    it(`leaves a write to a host it cannot prove is this computer to the permission rules under ${mode}, asking nothing of that host`, async () => {
      computer.asked.length = 0;
      const blocked: string[] = [];
      for (const entry of RULES) {
        for (const file of [entry.refused(), entry.allowed()]) {
          const rest = longOf(file).slice(2);
          for (const host of [REMOTE_HOSTS_NAME, 'forms-unknown.invalid', '--ffff-aff-ff01.ipv6-literal.net']) {
            const { run, canUseTool } = chat(mode);
            const result = await run(`\\\\${host}\\${file.slice(0, 1)}$${rest}`);
            if (result !== undefined || (mode === 'default mode' && canUseTool.mock.calls.length !== 1)) blocked.push(`${host} for ${file}`);
          }
        }
      }
      expect(blocked).toEqual([]);
      expect(computer.asked).toEqual([]);
    });

    it(`refuses a write through a WebDAV server on this computer under ${mode}, which no drive path places`, async () => {
      const { run, canUseTool } = chat(mode);
      const result = await run(`\\\\localhost@SSL\\DavWWWRoot${longOf(path.join(WORKTREE, 'a.ts')).slice(2)}`);
      expect(result?.reason).toContain('leads to a host that may be this computer');
      expect(canUseTool).not.toHaveBeenCalled();
    });
  }

  it.runIf(process.platform === 'win32')("reads the chat's hosts once for a write it places through this computer's admin share", async () => {
    const handler = new PermissionHandler(createFakePlatform(), getPiCodingAgent);
    handler.setCwd(WORKTREE);
    handler.setWorkspacePath(WORKTREE);
    handler.setDangerouslySkipPermissions(true);
    const allowedNetworkHosts = vi.fn((): Promise<ReadonlySet<string>> => Promise.resolve(new Set()));
    const gate: GatePermissionContext = { permissionHandler: handler, isPlanMode: () => false, shellCancel: new ShellCancelStore().forContext(() => undefined), machine: { platform: process.platform, allowedNetworkHosts } };
    const file = longOf(path.join(PROJECT, 'hosts.ts'));
    expect(await runPermissionGate(ev('write', { path: `\\\\localhost\\${file.slice(0, 1)}$${file.slice(2)}`, content: 'x' }), gate, undefined)).toBeUndefined();
    expect(allowedNetworkHosts).toHaveBeenCalledTimes(1);
  });
});
