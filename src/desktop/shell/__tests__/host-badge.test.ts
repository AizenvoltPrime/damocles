// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { PROJECT_CONNECTIONS, type ProjectConnection, type ShellProject } from '../../preload/shell-channels';
import ProjectHeader from '../components/ProjectHeader.vue';
import { shellI18n } from '../i18n';
import { FakeResizeObserver, PAGE_PROVIDE, STATE, fakeShellApi } from './fakes';

const mounted: VueWrapper[] = [];

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.unstubAllGlobals();
});

const loopback = (connection: ProjectConnection): ShellProject => ({
  key: 'loopback|c:\\work\\remote',
  name: 'remote',
  fsPath: 'C:\\work\\remote',
  trusted: true,
  authority: { kind: 'loopback', key: 'loopback', name: 'Local daemon' },
  platform: 'win32',
  connection,
  trash: false,
  running: 0,
  waiting: 0,
});

// The project header's badge for the selected project.
function mountWith([project]: readonly ShellProject[]): VueWrapper {
  const wrapper = mount(ProjectHeader, { props: { api: fakeShellApi(), project, projectKey: project?.key, newChatShortcut: 'Ctrl+N' }, global: { provide: PAGE_PROVIDE, plugins: [shellI18n] }, attachTo: document.body });
  mounted.push(wrapper);
  return wrapper;
}

describe('host badge', () => {
  it('shows no badge on a local project', () => {
    expect(mountWith(STATE.projects).find('[data-testid="host-badge"]').exists()).toBe(false);
  });

  it('names the host and gives each state its own glyph and words, pulsing only while connecting', () => {
    const glyphs = new Set<string>();
    const words: Record<ProjectConnection, string> = { connecting: 'Connecting', connected: 'Connected', failed: 'Couldn\'t connect', offline: 'Not connected' };
    for (const connection of PROJECT_CONNECTIONS) {
      const wrapper = mountWith([loopback(connection)]);
      const badge = wrapper.get('[data-testid="host-badge"]');
      expect(badge.text()).toBe('Local daemon');
      expect(badge.attributes('title')).toBe(`Local daemon, ${words[connection]}`);
      const dot = badge.get('[role="img"]');
      expect(dot.attributes('aria-label')).toBe(`Local daemon, ${words[connection]}`);
      expect(dot.attributes('data-connection')).toBe(connection);
      expect(dot.classes().includes('d-pulsing')).toBe(connection === 'connecting');
      glyphs.add(dot.get('svg').html());
      wrapper.unmount();
      mounted.splice(mounted.indexOf(wrapper), 1);
    }
    expect(glyphs.size).toBe(PROJECT_CONNECTIONS.length);
  });

  it('puts a remote project\'s path beside its badge, whole in the path\'s title', () => {
    const path = mountWith([loopback('connected')]).get('[data-testid="project-header-path"]');
    expect([path.text(), path.attributes('title')]).toEqual(['C:\\work\\remote', 'C:\\work\\remote']);
  });

  it('gives the where line the header\'s whole width, below the name and New chat rather than beside New chat', () => {
    const header = mountWith([loopback('connected')]).get('[data-testid="project-header"]');
    const where = header.get('[data-testid="project-header-where"]').element;
    const split = header.get('[data-testid="new-chat"]').element.parentElement!;
    expect([where.parentElement, split.parentElement]).toEqual([header.element, header.element]);
    expect(where.classList).toContain('col-span-2');
  });

  it('swaps the glyph in place when the state changes', async () => {
    const wrapper = mountWith([loopback('connecting')]);
    await wrapper.setProps({ project: loopback('connected') });
    const dot = wrapper.get('[data-testid="host-status-dot"]');
    expect(dot.attributes('data-connection')).toBe('connected');
    expect(dot.findAll('svg')).toHaveLength(1);
  });
});
