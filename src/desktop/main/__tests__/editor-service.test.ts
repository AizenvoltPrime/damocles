import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SettingsSectionId } from '../../../shared/settings-sections';
import { EDITOR_CONFIRM_DOCUMENT_BYTES, type ExtensionToWebviewMessage } from '../../../shared/types/messages';
import { fileBody, fileDocument, languageIdForName, memoryDocument, textBody, withEol } from '../platform/editor-document';
import { createDesktopEditorService, type ChatTabMessenger } from '../platform/editor-service';
import type { ActiveEditorContext } from '../../../platform/editor-service';
import type { EditorPane } from '../editor-pane';
import { englishText } from '../../../shared/localized-text';

let dir: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-editor-'));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function write(name: string, content: string | Buffer): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

describe('withEol', () => {
  const byRegex = (text: string, eol: '\n' | '\r\n'): string => text.replace(/\r\n|\r|\n/g, eol);

  it('gives every line ending as eol, as one regex replace does, for every text of up to six of CR, LF and a letter', () => {
    const texts = [''];
    for (let length = 1; length <= 6; length++) for (const text of [...texts]) if (text.length === length - 1) for (const char of ['\r', '\n', 'a']) texts.push(text + char);
    for (const text of texts) {
      for (const eol of ['\n', '\r\n'] as const) expect(withEol(text, eol), JSON.stringify([text, eol])).toBe(byRegex(text, eol));
    }
  });

  it('returns a text already in eol as it is', () => {
    const crlf = 'a\r\nb\r\n';
    expect(withEol(crlf, '\r\n')).toBe(crlf);
    expect(withEol('a\nb\n', '\n')).toBe('a\nb\n');
  });
});

describe('editor documents', () => {
  it('sends a file over 1 MB as text with its language', async () => {
    const content = `export const big = '${'x'.repeat(1024 * 1024 + 10)}';\n`;
    const doc = await fileDocument(write('big.ts', content));
    expect(doc).toEqual({ name: 'big.ts', path: path.join(dir, 'big.ts'), body: { kind: 'text', content, languageId: 'typescript' } });
  });

  it('refuses a file over the limit from its size without reading it', async () => {
    const file = path.join(dir, 'huge.log');
    const handle = fs.openSync(file, 'w');
    fs.ftruncateSync(handle, EDITOR_CONFIRM_DOCUMENT_BYTES + 1);
    fs.closeSync(handle);
    const open = vi.spyOn(fs.promises, 'open');
    try {
      expect(await fileBody(file, 'plaintext')).toEqual({ kind: 'tooLarge', bytes: EDITOR_CONFIRM_DOCUMENT_BYTES + 1, limitBytes: EDITOR_CONFIRM_DOCUMENT_BYTES });
      expect(open).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  });

  it('never sends content with a NUL byte in the first 8000 bytes', async () => {
    const early = Buffer.concat([Buffer.from('PNG'), Buffer.from([0]), Buffer.alloc(100, 0x41)]);
    expect(await fileBody(write('image.png', early), 'plaintext')).toEqual({ kind: 'binary' });
    const late = Buffer.concat([Buffer.alloc(8000, 0x41), Buffer.from([0])]);
    expect((await fileBody(write('late.txt', late), 'plaintext')).kind).toBe('text');
  });

  // Opening a FIFO would park a libuv thread until a writer appears.
  it.skipIf(process.platform === 'win32')('refuses a FIFO without opening it', async () => {
    const fifo = path.join(dir, 'pipe');
    execFileSync('mkfifo', [fifo]);
    expect(await fileBody(fifo, 'plaintext')).toEqual({ kind: 'notAFile' });
  });

  it('reads a file larger than one read chunk whole', async () => {
    const content = 'y'.repeat(200 * 1024);
    expect(await fileBody(write('chunks.txt', content), 'plaintext')).toEqual({ kind: 'text', content, languageId: 'plaintext' });
  });

  it('shows a missing file as empty text', async () => {
    expect(await fileBody(path.join(dir, 'absent.py'), 'python')).toEqual({ kind: 'text', content: '', languageId: 'python' });
  });

  // The view words it in its own language; no sentence of Damocles' own travels in `error`.
  it('states a folder as no file', async () => {
    expect(await fileBody(dir, 'plaintext')).toEqual({ kind: 'notAFile' });
  });

  it('applies the size and NUL rules to in-memory text', () => {
    expect(textBody('a\0b', 'plaintext')).toEqual({ kind: 'binary' });
    const over = 'é'.repeat(EDITOR_CONFIRM_DOCUMENT_BYTES / 2 + 1);
    expect(textBody(over, 'plaintext')).toEqual({ kind: 'tooLarge', bytes: EDITOR_CONFIRM_DOCUMENT_BYTES + 2, limitBytes: EDITOR_CONFIRM_DOCUMENT_BYTES });
    expect(memoryDocument('abc-original-app.tsx', 'x')).toEqual({ name: 'abc-original-app.tsx', body: { kind: 'text', content: 'x', languageId: 'typescript' } });
  });

  it('decodes a UTF-8 or UTF-16 byte order mark as VS Code does, leaving the mark out of the text', async () => {
    const text = 'Καλημέρα\r\n';
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
    const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]);
    const utf8 = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]);
    for (const [name, bytes] of [['le.ps1', le], ['be.txt', be], ['bom.md', utf8]] as const) {
      const body = await fileBody(write(name, bytes), 'plaintext');
      expect(body, name).toEqual({ kind: 'text', content: text, languageId: 'plaintext' });
    }
  });

  it('sniffs in-memory text for NUL in its first 8000 bytes, not characters', () => {
    const late = `${'é'.repeat(7000)}\0`;
    expect(textBody(late, 'plaintext').kind).toBe('text');
    expect(textBody(`${'é'.repeat(3000)}\0`, 'plaintext')).toEqual({ kind: 'binary' });
  });

  it('maps file names to Monaco language ids', () => {
    expect(languageIdForName('constructor')).toBe('plaintext');
    expect(languageIdForName('toString')).toBe('plaintext');
    expect(languageIdForName('C:\\src\\Main.CS')).toBe('csharp');
    expect(languageIdForName('/x/Dockerfile')).toBe('dockerfile');
    expect(languageIdForName('schema.proto')).toBe('proto');
    expect(languageIdForName('settings.jsonc')).toBe('json');
    expect(languageIdForName('Cargo.toml')).toBe('plaintext');
    expect(languageIdForName('README')).toBe('plaintext');
  });
});

describe('desktop editor service (D15 routing)', () => {
  function service(): {
    editor: ReturnType<typeof createDesktopEditorService>;
    delivered: Array<[string | undefined, ExtensionToWebviewMessage]>;
    posted: Array<[string, ExtensionToWebviewMessage]>;
    pane: string[];
    settingsOpened: Array<SettingsSectionId | undefined>;
    activate: (context: ActiveEditorContext, authority: string | undefined) => void;
  } {
    const delivered: Array<[string | undefined, ExtensionToWebviewMessage]> = [];
    const posted: Array<[string, ExtensionToWebviewMessage]> = [];
    const pane: string[] = [];
    const settingsOpened: Array<SettingsSectionId | undefined> = [];
    const tabs: ChatTabMessenger = {
      deliver: async (panelId, message) => {
        delivered.push([panelId, message]);
        return 'host-3';
      },
      post: (panelId, message) => { posted.push([panelId, message]); },
    };
    let active: { readonly context: ActiveEditorContext; readonly authority: string | undefined } = { context: { filePath: undefined, selection: undefined }, authority: undefined };
    const contextListeners: Array<(context: ActiveEditorContext | undefined) => void> = [];
    const fakePane = {
      openNamedPath: async (authority: string, filePath: string, opts: { line?: number; focus: boolean; preview?: boolean }) => {
        pane.push(`openNamedPath:${authority}:${path.basename(filePath)}:${JSON.stringify(opts)}`);
        return 'tab-1';
      },
      activeContext: () => active.context,
      activeAuthority: () => active.authority,
      onDidChangeActiveContext: (listener: (context: ActiveEditorContext | undefined) => void) => {
        contextListeners.push(listener);
        return { dispose: () => undefined };
      },
      openUntitled: (content: string, name: string, languageId: string, opts: { focus: boolean }) => {
        pane.push(`untitled:${name}:${languageId}:${content}:${String(opts.focus)}`);
      },
      showDiff: async (titleOf: (name: string) => string, filePath: string, _left: unknown, _right: unknown, opts: { focus: boolean }) => {
        const title = titleOf(path.basename(filePath));
        pane.push(`diff:${title}:${String(opts.focus)}`);
        return { close: () => { pane.push(`closeDiff:${title}`); } };
      },
      openSettingsFile: async (scope: string, key?: string) => {
        pane.push(`settings:${scope}:${key ?? ''}`);
      },
      isFileDirty: async (authority: string, filePath: string) => {
        pane.push(`isFileDirty:${authority}:${path.basename(filePath)}`);
        return path.basename(filePath) === 'dirty.ts';
      },
    } as unknown as EditorPane;
    const activate = (context: ActiveEditorContext, authority: string | undefined): void => {
      active = { context, authority };
      for (const listener of contextListeners) listener(context);
    };
    return { editor: createDesktopEditorService(tabs, () => fakePane, (section) => { settingsOpened.push(section); }, () => Promise.resolve(), englishText), delivered, posted, pane, settingsOpened, activate };
  }

  it('answers whether the pane holds unsaved changes to a file on this computer', async () => {
    const { editor, pane } = service();
    expect(await editor.isDirty('/w/dirty.ts')).toBe(true);
    expect(await editor.isDirty('/w/clean.ts')).toBe(false);
    expect(pane).toEqual(['isFileDirty:local:dirty.ts', 'isFileDirty:local:clean.ts']);
  });

  it('opens files in the editor pane, focused only when the caller did not set preserveFocus, at a valid line only', async () => {
    const { editor, delivered, pane } = service();
    await editor.openFile('/w/lines.py', { line: 2, panelId: 'host-1' });
    await editor.openFile('/w/lines.py', { line: 0, preserveFocus: true });
    expect(pane).toEqual(['openNamedPath:local:lines.py:{"focus":true,"line":2}', 'openNamedPath:local:lines.py:{"focus":false}']);
    expect(delivered).toEqual([]);
  });

  it('opens a markdown preview, an untitled buffer with a bundled language only, and settings files in the pane', async () => {
    const { editor, delivered, pane } = service();
    await editor.showMarkdownPreview('/tmp/damocles-system-prompt.md', { panelId: 'host-4' });
    await editor.openUntitled('<p>hi</p>', 'html', { panelId: 'host-4' });
    await editor.openUntitled('x', 'brainfuck');
    await editor.openSettingsFile('project', { key: 'damocles.desktop.files.exclude' });
    expect(pane).toEqual([
      'openNamedPath:local:damocles-system-prompt.md:{"focus":true,"preview":true}',
      'untitled:untitled.html:html:<p>hi</p>:true',
      'untitled:untitled.brainfuck:plaintext:x:true',
      'settings:project:damocles.desktop.files.exclude',
    ]);
    expect(delivered).toEqual([]);
  });

  it('shows a diff without an approval id in the pane, never in a chat', async () => {
    const { editor, delivered, pane } = service();
    const view = await editor.showDiff({ title: (name) => ({ message: '{0} (At checkpoint ↔ Current)', args: [name] }), filePath: '/w/a.ts', left: { name: 'x-a.ts', content: 'a' }, right: { path: '/w/a.ts' }, purpose: 'checkpoint', panelId: 'host-2' });
    const agent = await editor.showDiff({ title: (name) => ({ message: '{0}', args: [name] }), filePath: '/w/b.ts', left: { name: 'b.ts', content: 'a' }, right: { name: 'b2.ts', content: 'b' }, purpose: 'checkpoint', preserveFocus: true });
    await view.close();
    await agent.close();
    expect(pane).toEqual(['diff:a.ts (At checkpoint ↔ Current):true', 'diff:b.ts:false', 'closeDiff:a.ts (At checkpoint ↔ Current)', 'closeDiff:b.ts']);
    expect(delivered).toEqual([]);
  });

  it('posts an approval diff to the requesting chat, never to the pane, and closes it in the chat it went to, once', async () => {
    const { editor, delivered, posted, pane } = service();
    const file = write('edit.md', '# old\n');
    const view = await editor.showDiff({
      title: (name) => ({ message: '{0} (Current ↔ Proposed)', args: [name] }),
      filePath: file,
      left: { path: file },
      right: { name: 'tool-1-proposed-edit.md', content: '# new\n' },
      purpose: 'proposal',
      panelId: 'host-2',
      approvalId: 'tool-1',
    });
    const [[panelId, message]] = delivered as [[string | undefined, Extract<ExtensionToWebviewMessage, { type: 'editorShowDiff' }>]];
    expect(panelId).toBe('host-2');
    expect(message).toMatchObject({
      type: 'editorShowDiff',
      title: { message: '{0} (Current ↔ Proposed)', args: ['edit.md'] },
      purpose: 'proposal',
      approvalId: 'tool-1',
      original: { name: 'edit.md', path: file, body: { kind: 'text', content: '# old\n', languageId: 'markdown' } },
      modified: { name: 'tool-1-proposed-edit.md', body: { kind: 'text', content: '# new\n', languageId: 'markdown' } },
    });
    expect(pane).toEqual([]);
    expect(posted).toEqual([]);
    await view.close();
    await view.close();
    expect(posted).toEqual([['host-3', { type: 'editorCloseView', viewId: message.viewId }]]);
  });

  it('tells a local core about the active file only while it is on this computer, at a read and on every change', () => {
    const { editor, activate } = service();
    const local = { filePath: '/home/me/notes.md', selection: { text: 'mine', startLine: 1, endLine: 1 } };
    const host = { filePath: '/srv/app/.env', selection: { text: 'API_KEY=sk-host', startLine: 1, endLine: 1 } };
    const empty = { filePath: undefined, selection: undefined };
    const heard: unknown[] = [];
    editor.onDidChangeActiveContext((context) => heard.push(context));
    activate(local, 'local');
    expect(editor.getActiveContext()).toEqual(local);
    expect(editor.activeAuthority()).toBe('local');
    activate(host, 'loopback');
    expect(editor.getActiveContext()).toEqual(empty);
    activate(local, undefined);
    expect(heard).toEqual([local, empty, empty]);
  });

  it('opens host settings in the app settings at the section asked for, without a round trip through a chat', async () => {
    const { editor, delivered, settingsOpened } = service();
    await editor.openHostSettings('damocles.browser.devToolsPort', 'integrations');
    await editor.openHostSettings('damocles');
    expect(settingsOpened).toEqual(['integrations', undefined]);
    expect(delivered).toEqual([]);
  });
});
