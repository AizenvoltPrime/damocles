// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { i18n } from '@/i18n';
import { useArtifactsStore } from '@/stores/useArtifactsStore';
import { createArtifactHandlers } from '../artifact-handlers';

const toasts = vi.hoisted(() => [] as string[]);
vi.mock('vue-sonner', () => ({ toast: { info: (text: string) => void toasts.push(text) } }));

beforeEach(() => {
  setActivePinia(createPinia());
  i18n.global.locale.value = 'en';
  toasts.length = 0;
});

describe('artifactGalleryOpened', () => {
  it('toasts that the project\'s gallery opened in the editor, and nothing before a list named the project', () => {
    const opened = () => createArtifactHandlers().artifactGalleryOpened!({ type: 'artifactGalleryOpened' }, {} as never);
    opened();
    expect(toasts).toEqual([]);
    useArtifactsStore().setList({ projectName: 'acme-web', rows: [] });
    opened();
    expect(toasts).toEqual(['Opened Artifacts · acme-web in the editor']);
  });
});
