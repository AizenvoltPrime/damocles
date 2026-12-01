import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { __trustEmitter } from 'vscode';
import { createFakePlatform } from '../../../__mocks__/fake-platform';
import { createVsCodeTrustService } from '../trust-service';
import { readFileSync } from 'node:fs';
import { renderLocalizedText, type LocalizedText } from '../../../shared/localized-text';
import { createDesktopLocalizationService } from '../../../desktop/local-services/localization-service';
import { REPO_ROOT } from '../../../__mocks__/source-tree';
import { renderVsCode } from '../localization-service';
import { createVsCodePlatform } from '../index';
import { VSCODE_HOST_CAPABILITIES } from '../../../shared/types/messages';
import { createVsCodeDesignHost } from '../design-host';

// Tests of core code trust the fake to deliver what the VS Code host delivers.
function setWorkspaceFolders(fsPaths: readonly string[]): void {
  const folders = fsPaths.map((fsPath) => ({ uri: { fsPath, scheme: 'file' }, name: fsPath }));
  (vscode.workspace as unknown as { workspaceFolders: unknown }).workspaceFolders = folders;
}

afterEach(() => {
  setWorkspaceFolders([]);
  __trustEmitter.clear();
  vscode.__setTrusted(true);
});

describe.each([
  ['two open folders', ['/a', '/b']],
  ['an empty window', []],
])('onDidChangeTrust payload parity: %s', (_name, fsPaths) => {
  it('the fake grantTrust() default equals the VS Code payload', () => {
    setWorkspaceFolders(fsPaths);
    const vsCodeCb = vi.fn();
    createVsCodeTrustService().onDidChangeTrust(vsCodeCb);
    __trustEmitter.fire();

    const fake = createFakePlatform({ trusted: false, folders: fsPaths.map((fsPath) => ({ fsPath, name: fsPath })) });
    const fakeCb = vi.fn();
    fake.trust.onDidChangeTrust(fakeCb);
    fake.trust.grantTrust();

    expect(fakeCb.mock.calls).toEqual(vsCodeCb.mock.calls);
    expect(fake.trust.isTrusted('/elsewhere')).toBe(true);
  });
});

describe('file watcher glob parity', () => {
  it('the fake matches a workspace glob relative to each open folder, as both hosts do', () => {
    const folder = path.resolve('/ws/a');
    const fake = createFakePlatform({ folders: [{ fsPath: folder, name: 'a' }] });
    const changed = vi.fn();
    fake.fileWatchers.watchWorkspace('.damocles/settings.json').onDidChange(changed);
    const watcher = fake.fileWatchers.workspaceWatcher('.damocles/settings.json');

    watcher.fireChange(path.join(folder, '.damocles', 'settings.json'));
    watcher.fireChange(path.join(folder, 'nested', '.damocles', 'settings.json'));
    watcher.fireChange(path.resolve('/elsewhere/.damocles/settings.json'));

    expect(changed.mock.calls).toEqual([[path.join(folder, '.damocles', 'settings.json')]]);
  });

  it('the fake matches a watch glob relative to its base', () => {
    const base = path.resolve('/home/u/.damocles');
    const fake = createFakePlatform();
    const created = vi.fn();
    fake.fileWatchers.watch(base, '*.json').onDidCreate(created);
    const watcher = fake.fileWatchers.watcher(base, '*.json');

    watcher.fireCreate(path.join(base, 'mcp.json'));
    watcher.fireCreate(path.join(base, 'sub', 'mcp.json'));
    watcher.fireCreate(path.join(base, 'notes.md'));

    expect(created.mock.calls).toEqual([[path.join(base, 'mcp.json')]]);
  });
});

describe('isTrusted parity', () => {
  it('both ignore the folder path and answer the window state', () => {
    vscode.__setTrusted(false);
    const fake = createFakePlatform({ trusted: false });
    expect([createVsCodeTrustService().isTrusted('/a'), fake.trust.isTrusted('/a')]).toEqual([false, false]);
    vscode.__setTrusted(true);
    fake.trust.setTrusted(true);
    expect([createVsCodeTrustService().isTrusted('/b'), fake.trust.isTrusted('/b')]).toEqual([true, true]);
  });
});

describe('localization parity', () => {
  // each form LocalizedText takes, in the bundle and outside it
  const TEXTS: readonly LocalizedText[] = [
    { message: 'Back' },
    { message: 'Agent: {0}', args: ['reviewer'] },
    { message: 'Agent: {0}' },
    { message: '{0} files changed on {1} while you were offline. Your saves are kept in the merge editor.', args: [{ number: 12345.5 }, 'prod-1'] },
    { message: 'Could not delete the worktree "{0}": {1}', args: ['wt', { message: 'Files were added to it after you confirmed.' }] },
    { message: 'Could not delete the worktree "{0}": {1}', args: ['{1}', 7] },
    { message: 'A message in no bundle: {0} {1}', args: [{ number: 0.5 }] },
  ];
  const GREEK = JSON.parse(readFileSync(path.join(REPO_ROOT, 'l10n', 'bundle.l10n.el.json'), 'utf8')) as Record<string, string>;

  afterEach(() => {
    vscode.__setL10nBundle(undefined);
    vscode.__setLanguage('en');
  });

  it.each([['en', undefined], ['el', GREEK]] as const)('VS Code renders core\'s text as the views and desktop main do, in %s', (language, bundle) => {
    vscode.__setL10nBundle(bundle);
    vscode.__setLanguage(language);
    const translate = (key: string): string | undefined => (bundle !== undefined && Object.hasOwn(bundle, key) ? bundle[key] : undefined);
    const desktop = createDesktopLocalizationService(REPO_ROOT, language, () => undefined);
    for (const text of TEXTS) {
      const views = renderLocalizedText(text, translate, language);
      expect([renderVsCode(text), desktop.render(text)]).toEqual([views, views]);
    }
    expect(renderVsCode(TEXTS[3]!)).toMatch(language === 'el' ? /^12\.345,5 / : /^12,345\.5 /);
    // an argument holding {1} is not filled again
    expect(renderVsCode(TEXTS[5]!)).toMatch(/\{1\}.*: 7$/);
  });
});

describe('host capabilities parity', () => {
  it('the fake platform offers what the VS Code host offers', () => {
    expect(createFakePlatform().capabilities).toStrictEqual(VSCODE_HOST_CAPABILITIES);
  });

  it('VS Code keeps every affordance it had before the handshake, shows no setting sources and never loads Monaco', () => {
    expect(VSCODE_HOST_CAPABILITIES).toStrictEqual({
      voice: true,
      hostSpeechExtensions: true,
      hostSettingsEditor: true,
      diffReview: true,
      settingsSources: false,
      monaco: false,
      ideContext: true,
      damoclesTheme: false,
      settingsInPanel: true,
      historyInPanel: true,
      folderPickerInPanel: true,
      fileMentionDrop: false,
      windowLayout: false,
      chatReview: false,
      worktrees: false,
      bypassPermissions: true,
      globalMemoryOnServer: false,
      designPreview: false,
    });
  });

  describe('global memory is the server\'s only where the extension itself runs there', () => {
    const contextOfKind = (extensionKind: vscode.ExtensionKind) => ({
      extensionUri: { fsPath: REPO_ROOT },
      globalStorageUri: { fsPath: path.join(REPO_ROOT, 'fixture-user-data', 'User', 'globalStorage', 'damocles.damocles') },
      subscriptions: [],
      secrets: {},
      globalState: {},
      workspaceState: {},
      extension: { packageJSON: { version: '9.9.9' }, extensionKind },
    }) as unknown as vscode.ExtensionContext;
    // VS Code defines env.remoteName in the local extension host too whenever a remote one exists.
    const inWindow = (remoteName: string | undefined, run: () => void): void => {
      const env = vscode.env as { remoteName?: string };
      if (remoteName !== undefined) env.remoteName = remoteName;
      try {
        run();
      } finally {
        delete env.remoteName;
      }
    };

    it('a remote window with the extension on the workspace side reports true', () => {
      inWindow('ssh-remote', () => {
        expect(createVsCodePlatform(contextOfKind(vscode.ExtensionKind.Workspace)).capabilities)
          .toStrictEqual({ ...VSCODE_HOST_CAPABILITIES, globalMemoryOnServer: true });
      });
    });

    it('a remote window with the extension forced to the UI side reports false', () => {
      inWindow('ssh-remote', () => {
        expect(createVsCodePlatform(contextOfKind(vscode.ExtensionKind.UI)).capabilities.globalMemoryOnServer).toBe(false);
      });
    });

    it('a local window reports false', () => {
      inWindow(undefined, () => {
        expect(createVsCodePlatform(contextOfKind(vscode.ExtensionKind.UI)).capabilities).toStrictEqual(VSCODE_HOST_CAPABILITIES);
      });
    });
  });
});

describe('design host parity', () => {
  it('the fake platform opens designs in the browser as the VS Code platform does', () => {
    const vsCode = createVsCodeDesignHost(createFakePlatform().shell);
    try {
      const members = (host: object): string[] => Object.keys(host).filter((key) => key !== 'dispose' && typeof (host as Record<string, unknown>)[key] === 'function').sort();
      expect(members(createFakePlatform().design!)).toEqual(members(vsCode));
    } finally {
      vsCode.dispose();
    }
  });
});
