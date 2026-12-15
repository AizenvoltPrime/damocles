// @vitest-environment happy-dom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, reactive, shallowRef, Teleport, type PropType } from 'vue';
import type { TerminalInfo } from '../../preload/terminal-channels';
import TerminalView from '../terminal/TerminalView.vue';
import { editorHostOf, TERMINAL_STORE, type TerminalStore } from '../terminal/terminal-store';
import { shellI18n } from '../i18n';
import { TERMINAL_STATE, fakeShellApi } from './fakes';

const xterms: Array<{ options: Record<string, unknown> }> = [];
vi.mock('@xterm/xterm', () => {
  const disposable = { dispose: () => undefined };
  class Terminal {
    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
      xterms.push(this);
    }
    cols = 80;
    rows = 24;
    options: Record<string, unknown>;
    element: HTMLElement | undefined;
    modes = { bracketedPasteMode: false };
    unicode = { activeVersion: '' };
    buffer = { active: { viewportY: 0, baseY: 0 } };
    loadAddon(): void {}
    registerLinkProvider = () => disposable;
    registerMarker = () => undefined;
    parser = { registerCsiHandler: () => disposable };
    attachCustomKeyEventHandler(): void {}
    onData = () => disposable;
    onBinary = () => disposable;
    onScroll = () => disposable;
    onResize = () => disposable;
    onWriteParsed = () => disposable;
    open(parent: HTMLElement): void {
      this.element = document.createElement('div');
      const screen = document.createElement('div');
      screen.className = 'xterm-screen';
      this.element.append(screen);
      parent.append(this.element);
    }
    write(_data: string, parsed?: () => void): void {
      parsed?.();
    }
    resize(): void {}
    reset(): void {}
    focus(): void {}
    hasSelection = () => false;
    dispose(): void {}
  }
  return { Terminal };
});
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { proposeDimensions = () => undefined; fit(): void {} } }));
vi.mock('@xterm/addon-search', () => ({ SearchAddon: class {} }));
vi.mock('@xterm/addon-unicode11', () => ({ Unicode11Addon: class {} }));
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));

// Each panel computes its own text color, as its adapted rules over a wallpaper make it; the page root computes the theme's.
const TEXT: Record<string, string> = { root: '#101010', terminal: '#202020', editor: '#303030' };
const styled: Element[] = [];

beforeAll(() => {
  Object.defineProperty(document, 'fonts', { value: { load: async () => [] }, configurable: true });
  vi.stubGlobal('IntersectionObserver', class {
    observe(): void {}
    disconnect(): void {}
  });
  vi.stubGlobal('getComputedStyle', (element: Element) => {
    styled.push(element);
    const panel = element.closest<HTMLElement>('[data-wallpaper-panel]')?.dataset.wallpaperPanel ?? 'root';
    return { getPropertyValue: (name: string) => (name === '--d-text' ? TEXT[panel] : '') };
  });
});

const store = { state: shallowRef(TERMINAL_STATE), focusRequest: shallowRef(null), pasteRequest: shallowRef(null), actionRequest: shallowRef(null), editorHosts: shallowRef(new Map()), screenWaits: () => false, attach: () => () => undefined } as unknown as TerminalStore;

let wrapper: VueWrapper | undefined;
afterEach(() => {
  wrapper?.unmount();
  document.body.replaceChildren();
  document.body.className = '';
  styled.length = 0;
  store.editorHosts.value = new Map();
  TEXT.terminal = '#202020';
});

const info: TerminalInfo = {
  id: 'term-1', title: 'bash', name: null, profileId: 'bash', icon: 'bash', customIcon: null, color: null, projectKey: 'alpha', projectName: 'alpha', status: 'running', exitCode: null, description: null, running: null, integrated: true, restoring: false, windowsBuild: null, pathFlavor: 'posix', placement: 'panel',
};

function panel(name: 'terminal' | 'editor'): HTMLElement {
  const element = document.createElement('div');
  element.dataset.wallpaperPanel = name;
  document.body.append(element);
  return element;
}

// The view moves between panels through a deferred Teleport into its editor host, as TerminalPanes renders it.
const Placed = defineComponent({
  props: { terminal: { type: Object as PropType<TerminalInfo>, required: true } },
  setup(props) {
    const api = fakeShellApi();
    return () => h(Teleport, { to: editorHostOf(store, props.terminal), disabled: editorHostOf(store, props.terminal) === null, defer: true }, [
      h(TerminalView, { api, terminal: props.terminal, shown: true, settings: TERMINAL_STATE.settings, passKeys: [], platform: 'linux', splitShortcut: 'Ctrl+Shift+5', screenReader: false }),
    ]);
  },
});

const xterm = (): { options: Record<string, unknown> } => xterms.at(-1)!;
const foreground = (): unknown => (xterm().options.theme as { foreground: string }).foreground;
const mountPlaced = (terminal: TerminalInfo): VueWrapper => mount(Placed, { props: { terminal }, attachTo: panel('terminal'), global: { plugins: [shellI18n], provide: { [TERMINAL_STORE as symbol]: store } } });
const hostEditor = (element: HTMLElement): void => {
  store.editorHosts.value = new Map([[info.id, element]]);
};
// The preload's theme switch, which watchHostTheme observes; happy-dom delivers mutation records in a later task.
async function switchHostTheme(): Promise<void> {
  document.body.className = document.body.className === 'vscode-light' ? 'vscode-dark' : 'vscode-light';
  await new Promise((resolve) => setTimeout(resolve));
  await flushPromises();
}

describe('terminal view theme', () => {
  it('reads its first theme on its own element, in the panel it mounts in', async () => {
    wrapper = mountPlaced(info);
    await flushPromises();
    expect(foreground()).toBe(TEXT.terminal);
    expect(styled).toContain(wrapper.find('.terminal-host').element);
  });

  // The placement changes outside a render, so a watcher flushed before the render would read the panel the view is leaving.
  it('reads the editor panel once the view has moved there, and the terminal panel once it is back', async () => {
    const editor = panel('editor');
    hostEditor(editor);
    const terminal = reactive({ ...info });
    wrapper = mountPlaced(terminal);
    await flushPromises();
    terminal.placement = 'editor';
    await flushPromises();
    expect(editor.querySelector('.terminal-host')).not.toBeNull();
    expect(foreground()).toBe(TEXT.editor);
    terminal.placement = 'panel';
    await flushPromises();
    expect(editor.querySelector('.terminal-host')).toBeNull();
    expect(foreground()).toBe(TEXT.terminal);
  });

  // Main sends the terminal's editor tab after its placement, and the view moves only once that tab's host element exists.
  it('reads the editor panel when its editor host appears after the placement change', async () => {
    const terminal = reactive({ ...info });
    wrapper = mountPlaced(terminal);
    await flushPromises();
    terminal.placement = 'editor';
    await flushPromises();
    expect(foreground()).toBe(TEXT.terminal);
    const editor = panel('editor');
    hostEditor(editor);
    await flushPromises();
    expect(editor.querySelector('.terminal-host')).not.toBeNull();
    expect(foreground()).toBe(TEXT.editor);
  });

  // xterm compares its theme by reference and repaints the whole screen for a new object.
  it('keeps its theme object when a host theme change leaves its colors unchanged', async () => {
    wrapper = mountPlaced(info);
    await flushPromises();
    const applied = xterm().options.theme;
    await switchHostTheme();
    expect(xterm().options.theme).toBe(applied);
    TEXT.terminal = '#404040';
    await switchHostTheme();
    expect(foreground()).toBe('#404040');
  });
});
