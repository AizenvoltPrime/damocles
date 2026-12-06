import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesignVersionList } from '../../../shared/types/bundles';
import type { BundleChat } from '../artifacts/artifact-bundles';
import { ArtifactTransfer } from '../artifacts/artifact-transfer';
import { DesignBundles, type DesignBundlesDeps } from '../design/design-bundles';

const DESIGN = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.design';
const TRANSFER = '0123456789abcdef0123456789abcdef';
const chat: BundleChat = { panelId: 'chat-1', authority: 'local' };
const remoteChat: BundleChat = { panelId: 'chat-2', authority: 'ssh:devbox' };
const LIST: DesignVersionList = {
  title: 'Dashboard redesign',
  versions: [
    { version: 1, finishedAt: 1, unavailable: { message: 'Finished before Damocles kept version files' } },
    { version: 4, finishedAt: 2, size: 4_100_000, decisions: 11, screens: 6, referencesSize: 0, references: 0, feedback: 0 },
  ],
};

let dir: string;
let toasts: string[];
let ended: string[];

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'damocles-design-bundles-'));
  toasts = [];
  ended = [];
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const t = (message: string, ...args: Array<string | number>): string => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)]));

function setUp(overrides: Partial<DesignBundlesDeps> = {}): { bundles: DesignBundles; deps: DesignBundlesDeps } {
  const bytes = new TextEncoder().encode('PK design');
  const deps: DesignBundlesDeps = {
    transfer: new ArtifactTransfer({ platform: process.platform, log: () => undefined }),
    served: () => true,
    versions: vi.fn(async () => LIST),
    exportStart: vi.fn(async () => ({ transferId: TRANSFER, size: bytes.byteLength, fileName: 'dashboard-redesign-v4.damocles-design' })),
    exportWire: () => ({ chunk: async () => ({ bytes }), end: async (id) => void ended.push(id) }),
    askExport: vi.fn(async () => ({ version: 4, includeReferences: true })),
    pickSavePath: vi.fn(async (name) => path.join(dir, name)),
    notify: async (_severity, message) => {
      toasts.push(message);
      return undefined;
    },
    hostName: (authority) => (authority === 'local' ? undefined : 'devbox'),
    updateServer: vi.fn(async () => undefined),
    t,
    render: (text) => text.message,
    log: () => undefined,
    ...overrides,
  };
  return { bundles: new DesignBundles(deps), deps };
}

describe('design export', () => {
  it('asks the dialog, starts the export for its choice, saves at the path the Save dialog answered and names it in the toast', async () => {
    const { bundles, deps } = setUp();
    await bundles.exportDesign(chat, DESIGN);
    expect(deps.askExport).toHaveBeenCalledWith(LIST);
    expect(deps.exportStart).toHaveBeenCalledWith(chat, DESIGN, 4, true);
    expect(deps.pickSavePath).toHaveBeenCalledWith('dashboard-redesign-v4.damocles-design');
    expect(await fs.readFile(path.join(dir, 'dashboard-redesign-v4.damocles-design'), 'utf8')).toBe('PK design');
    expect(toasts).toEqual(['Exported Dashboard redesign v4 to dashboard-redesign-v4.damocles-design']);
    expect(ended).toEqual([TRANSFER]);
  });

  it('starts no export when the Save dialog is cancelled, and names the file from the title main shows, never a name core sent', async () => {
    const { bundles, deps } = setUp({
      versions: vi.fn(async () => ({ ...LIST, title: '../../Ünsafe \u202e title' })),
      exportStart: vi.fn(async () => ({ transferId: TRANSFER, size: 1, fileName: '../../evil.exe' })),
      pickSavePath: vi.fn(async () => undefined),
    });
    await bundles.exportDesign(chat, DESIGN);
    expect(deps.pickSavePath).toHaveBeenCalledWith('nsafe-u-202e-title-v4.damocles-design');
    expect(deps.exportStart).not.toHaveBeenCalled();
    expect(ended).toEqual([]);
    expect(toasts).toEqual([]);
  });

  it('refuses before the dialog: an old server, a design the chat cannot open, and one with no version to export', async () => {
    const old = setUp({ served: () => false });
    await old.bundles.exportDesign(remoteChat, DESIGN);
    const closed = setUp({ versions: vi.fn(async () => undefined) });
    await closed.bundles.exportDesign(chat, DESIGN);
    const none = setUp({ versions: vi.fn(async () => ({ ...LIST, versions: [LIST.versions[0]!] })) });
    await none.bundles.exportDesign(chat, DESIGN);
    expect([old, closed, none].map(({ deps }) => (deps.askExport as ReturnType<typeof vi.fn>).mock.calls.length)).toEqual([0, 0, 0]);
    expect(toasts).toEqual([
      `Could not export ${DESIGN}: Update the Damocles server on devbox to import and export designs.`,
      `Could not export ${DESIGN}: The chat cannot open this design.`,
      'Could not export Dashboard redesign: Finished before Damocles kept version files',
    ]);
  });

  it('offers the server update on an outdated server\'s toast, and its Update server runs it for the chat\'s host', async () => {
    const { bundles, deps } = setUp({ served: () => false, notify: vi.fn(async (_severity, _message, actions) => actions?.[0]) });
    await bundles.exportDesign(remoteChat, DESIGN);
    expect(deps.notify).toHaveBeenCalledWith('error', `Could not export ${DESIGN}: Update the Damocles server on devbox to import and export designs.`, ['Update server']);
    await vi.waitFor(() => expect(deps.updateServer).toHaveBeenCalledWith(remoteChat.authority));
  });

  it('shows core\'s refusal and stops on Cancel', async () => {
    const refused = setUp({ exportStart: vi.fn(async () => ({ refused: { message: 'This design\'s bundle would be larger than 100 MB, the most Damocles writes.' } })) });
    await refused.bundles.exportDesign(chat, DESIGN);
    const cancelled = setUp({ askExport: vi.fn(async () => undefined) });
    await cancelled.bundles.exportDesign(chat, DESIGN);
    expect(cancelled.deps.exportStart).not.toHaveBeenCalled();
    expect(toasts).toEqual(['Could not export Dashboard redesign: This design\'s bundle would be larger than 100 MB, the most Damocles writes.']);
  });

  it('says the chat is not loaded only when core reports that, and logs any other failure behind a generic reason', async () => {
    const missing = setUp({ versions: vi.fn(async () => { throw new Error('The chat is not loaded'); }) });
    await missing.bundles.exportDesign(chat, DESIGN);
    const logged: string[] = [];
    const broken = setUp({ exportStart: vi.fn(async () => { throw new Error('An object failed its hash'); }), log: (line) => logged.push(line) });
    await broken.bundles.exportDesign(chat, DESIGN);
    expect(toasts).toEqual([`Could not export ${DESIGN}: The chat is not loaded.`, 'Could not export Dashboard redesign: The design could not be exported.']);
    expect(logged).toEqual([`[bundles] exporting design ${DESIGN} failed in its chat step: An object failed its hash`]);
  });
});
