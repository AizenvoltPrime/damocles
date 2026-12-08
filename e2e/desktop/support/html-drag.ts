import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { settledBox } from './ui';

export interface DragPoint {
  readonly x: number;
  readonly y: number;
}

// The press lands `x` px from the element's left edge, at its mid-height.
export interface DragSource {
  readonly element: Locator;
  readonly x: number;
}

// A native HTML5 drag under way: each call reaches the page as the browser's own drag events at that point.
export interface HtmlDrag {
  // dragenter, then dragover
  over(point: DragPoint): Promise<void>;
  // dragenter, dragover and drop, then the button's release
  drop(point: DragPoint): Promise<void>;
  // the drag ends with no drop, as Escape ends it
  cancel(): Promise<void>;
}

type DragData = { items: Array<{ mimeType: string; data: string }>; dragOperationsMask: number };

/**
 * Where to press on `source` once it rests. Chromium drags the draggable node it hit-tests at the press point when the pointer
 * crosses the drag threshold, so a source still gliding or growing into place can leave the point before the drag starts.
 */
async function pressPoint(source: DragSource): Promise<DragPoint> {
  const box = await settledBox(source.element);
  // whole pixels, as Blink floors the press point it hit-tests
  const point = { x: Math.round(box.x + source.x), y: Math.round(box.y + box.height / 2) };
  const other = await source.element.evaluate((element, { x, y }) => {
    const top = document.elementFromPoint(x, y);
    if (top !== null && element.contains(top)) return null;
    return top === null ? 'nothing' : (top.cloneNode(false) as Element).outerHTML.slice(0, 300);
  }, point);
  if (other !== null) throw new Error(`the drag source is not under ${point.x},${point.y}; the topmost element there is ${other}`);
  return point;
}

/**
 * Presses on `from` and moves until Chromium starts the page's drag, which CDP intercepts instead of handing it to the OS (a
 * synthetic mouse never drives an OS drag loop); `run` then moves and drops it through Input.dispatchDragEvent with the data
 * the page's dragstart set.
 */
export async function htmlDrag(app: ElectronApplication, page: Page, from: DragSource, run: (drag: HtmlDrag) => Promise<void>): Promise<void> {
  const start = await pressPoint(from);
  const cdp = await app.context().newCDPSession(page);
  let timer: NodeJS.Timeout | undefined;
  try {
    await cdp.send('Input.setInterceptDrags', { enabled: true });
    const intercepted = new Promise<DragData>((resolve) => cdp.once('Input.dragIntercepted', (event) => resolve(event.data)));
    const mouse = (type: 'mouseMoved' | 'mousePressed' | 'mouseReleased', x: number, y: number) =>
      cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
    await mouse('mouseMoved', start.x, start.y);
    await mouse('mousePressed', start.x, start.y);
    for (let step = 1; step <= 5; step++) await mouse('mouseMoved', start.x + step * 4, start.y + step * 2);
    const data = await Promise.race([intercepted, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no drag started at ${start.x},${start.y}`)), 5000);
    })]);
    let entered = false;
    let last: DragPoint = start;
    const over = async (point: DragPoint): Promise<void> => {
      last = point;
      if (!entered) await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', ...point, data });
      entered = true;
      await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', ...point, data });
    };
    await run({
      over,
      async drop(point) {
        await over(point);
        await cdp.send('Input.dispatchDragEvent', { type: 'drop', ...point, data });
        await mouse('mouseReleased', point.x, point.y);
      },
      async cancel() {
        await cdp.send('Input.dispatchDragEvent', { type: 'dragCancel', ...last, data });
        await mouse('mouseReleased', last.x, last.y);
      },
    });
  } finally {
    clearTimeout(timer);
    try {
      await cdp.send('Input.setInterceptDrags', { enabled: false });
    } finally {
      await cdp.detach();
    }
  }
}

/** Drags `from` and drops it at `to`. */
export function dragAndDrop(app: ElectronApplication, page: Page, from: DragSource, to: DragPoint): Promise<void> {
  return htmlDrag(app, page, from, (drag) => drag.drop(to));
}
