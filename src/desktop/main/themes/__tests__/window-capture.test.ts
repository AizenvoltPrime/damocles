import { describe, expect, it, vi } from 'vitest';
import { presentedFrame, type CaptureContents } from '../window-capture';

// A draft screenshot captures right after the pages acknowledged the draft; a copy of whatever frame the compositor holds
// (capturePage) can still show the look from before, so the capture must be one that forces and waits for a new frame.

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const CAPTURE = 'Page.captureScreenshot {"format":"png","fromSurface":true,"captureBeyondViewport":false}';
const answered = async (): Promise<unknown> => ({ data: Buffer.from(PNG).toString('base64') });
const presentedAt = (calls: string[]) => vi.fn(async () => {
  calls.push('presented');
  return true;
});

function fakeContents(answer: (call: number) => Promise<unknown>, attachedBefore = false): CaptureContents & { readonly calls: string[] } {
  let attached = attachedBefore;
  const calls: string[] = [];
  return {
    calls,
    isDestroyed: () => false,
    debugger: {
      isAttached: () => attached,
      attach: () => {
        calls.push('attach');
        attached = true;
      },
      detach: () => {
        calls.push('detach');
        attached = false;
      },
      sendCommand: vi.fn(async (method: string, params?: object) => {
        calls.push(`${method} ${JSON.stringify(params)}`);
        return answer(calls.filter((call) => call.startsWith('Page.captureScreenshot')).length);
      }),
    },
  };
}

describe('presentedFrame', () => {
  it('takes the page from its surface after a forced redraw, never a copy of the frame it holds, and detaches after', async () => {
    const contents = fakeContents(answered);
    await expect(presentedFrame(contents, presentedAt(contents.calls))).resolves.toEqual(PNG);
    expect(contents.calls).toEqual(['attach', CAPTURE, 'detach']);
  });

  it('leaves a debugger attached before it attached', async () => {
    const contents = fakeContents(answered, true);
    await presentedFrame(contents, presentedAt(contents.calls));
    expect(contents.calls).toEqual([CAPTURE]);
  });

  it('detaches when the capture fails or answers no image', async () => {
    const failed = fakeContents(async () => {
      throw new Error('Target closed');
    });
    await expect(presentedFrame(failed, presentedAt(failed.calls))).rejects.toThrow('Target closed');
    expect(failed.calls.at(-1)).toBe('detach');
    const empty = fakeContents(async () => ({}));
    await expect(presentedFrame(empty, presentedAt(empty.calls))).rejects.toThrow('The page returned no capture');
    expect(empty.calls.at(-1)).toBe('detach');
    // a page that answered something other than a copy with no image is never waited for
    expect([...failed.calls, ...empty.calls]).not.toContain('presented');
  });

  // a GPU process crash drops the copy in flight; Chromium starts a new one and the page presents again on it
  it('takes the page again once it presented a frame after a copy that held no image, as across a GPU process restart', async () => {
    const contents = fakeContents(async (call) => {
      if (call === 1) throw new Error('Unable to capture screenshot');
      return answered();
    });
    await expect(presentedFrame(contents, presentedAt(contents.calls))).resolves.toEqual(PNG);
    expect(contents.calls).toEqual(['attach', CAPTURE, 'detach', 'presented', 'attach', CAPTURE, 'detach']);
  });

  it('fails with the copy that held no image when the page presents no frame, and takes it once only', async () => {
    const blank = fakeContents(async () => {
      throw new Error('Unable to capture screenshot');
    });
    const presented = vi.fn(async () => false);
    await expect(presentedFrame(blank, presented)).rejects.toThrow('Unable to capture screenshot');
    expect(blank.calls).toEqual(['attach', CAPTURE, 'detach']);
    expect(presented).toHaveBeenCalledOnce();
    const again = fakeContents(async () => {
      throw new Error('Unable to capture screenshot');
    });
    await expect(presentedFrame(again, presentedAt(again.calls))).rejects.toThrow('Unable to capture screenshot');
    expect(again.calls).toEqual(['attach', CAPTURE, 'detach', 'presented', 'attach', CAPTURE, 'detach']);
  });
});
