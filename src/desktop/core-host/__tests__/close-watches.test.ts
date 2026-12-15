import { describe, expect, it, vi } from 'vitest';
import { createFakePlatform } from '../../../__mocks__/fake-platform';

const steps = vi.hoisted(() => ({ list: [] as string[], platform: undefined as unknown }));

vi.mock('../../../core/link-index', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../core/link-index')>()),
  disposeLinkIndex: (host: unknown) => steps.list.push(host === steps.platform ? 'dispose link index' : 'dispose another platform\'s link index'),
}));

import { closeWatches } from '../close-watches';

describe('closing core\'s watches', () => {
  // the file watchers' close waits for the FSEvents hub's unsubscribes started by then
  it('closes the link index\'s watches before the file watchers\' close starts', async () => {
    const platform = createFakePlatform();
    steps.platform = platform;
    await closeWatches(platform, {
      close: async () => {
        steps.list.push('close file watchers');
      },
    });
    expect(steps.list).toEqual(['dispose link index', 'close file watchers']);
  });
});
