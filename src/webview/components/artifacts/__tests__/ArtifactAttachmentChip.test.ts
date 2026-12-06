// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import type { ArtifactAttachmentInfo } from '@shared/types/chat-attachment';
import { i18n } from '@/i18n';
import TerminalAttachmentStrip from '../../TerminalAttachmentStrip.vue';

const DASHBOARD: ArtifactAttachmentInfo = { id: 'a1', kind: 'artifact', artifactId: 'chat-1.release-dashboard', title: 'Release dashboard' };
const CHECKLIST: ArtifactAttachmentInfo = { id: 'a2', kind: 'artifact', artifactId: 'chat-1.release-checklist', title: 'Release notes checklist' };

const mounted: VueWrapper[] = [];
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.body.innerHTML = '';
});

function strip(attachments: readonly ArtifactAttachmentInfo[]): VueWrapper {
  const wrapper = mount(TerminalAttachmentStrip, { props: { attachments }, attachTo: document.body, global: { plugins: [i18n] } });
  mounted.push(wrapper);
  return wrapper;
}

describe('the attached artifact chip', () => {
  it('names its remove button "Remove <title>", announces the arrival and asks to remove it by id', async () => {
    const wrapper = strip([]);
    await wrapper.setProps({ attachments: [DASHBOARD] });
    const remove = wrapper.get('[data-testid="artifact-attachment-remove"]');
    expect(remove.attributes('aria-label')).toBe('Remove Release dashboard');
    expect(wrapper.get('[aria-live="polite"]').text()).toBe('Artifact attached: Release dashboard');

    await remove.trigger('click');
    expect(wrapper.emitted('remove')).toEqual([['a1']]);
  });

  it('shows the version core attached, after the title, and none from a core that names no version', () => {
    const wrapper = strip([{ ...DASHBOARD, version: 12 }, CHECKLIST]);
    const version = wrapper.get('[data-attachment-id="a1"] [data-testid="artifact-attachment-version"]');
    expect(version.text()).toBe('v12');
    expect(version.classes()).toEqual(expect.arrayContaining(['font-mono', 'text-(--d-muted)']));
    expect(wrapper.get('[data-attachment-id="a1"]').text()).toBe('Release dashboard v12');
    expect(wrapper.find('[data-attachment-id="a2"] [data-testid="artifact-attachment-version"]').exists()).toBe(false);
  });

  it('hands focus to the next chip\'s remove button once core drops the removed one', async () => {
    const wrapper = strip([DASHBOARD, CHECKLIST]);
    const first = wrapper.get<HTMLButtonElement>('[data-attachment-id="a1"] [data-testid="artifact-attachment-remove"]');
    first.element.focus();
    await first.trigger('click');
    await wrapper.setProps({ attachments: [CHECKLIST] });
    await nextTick();
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Remove Release notes checklist');
  });
});
