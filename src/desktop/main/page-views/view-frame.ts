import type { Rectangle, WebContentsView } from 'electron';

/** The frame the shell reports for its active page tab, in window DIP, and the view's zoom factor. */
export interface ViewFrame {
  readonly tabId: string;
  readonly bounds: Rectangle;
  readonly radius: number;
  readonly zoomFactor: number;
}

/** The reported rectangle cut to the window's content; undefined when nothing of it is inside. */
export function frameArea(reported: Rectangle | undefined, window: { isDestroyed(): boolean; getContentBounds(): Rectangle }): Rectangle | undefined {
  // the shell's report can lag a resize by a frame, so a view never extends past the window
  if (!reported || window.isDestroyed()) return undefined;
  const { width, height } = window.getContentBounds();
  const x = Math.min(Math.max(0, reported.x), width);
  const y = Math.min(Math.max(0, reported.y), height);
  const area = { x, y, width: Math.min(reported.width, width - x), height: Math.min(reported.height, height - y) };
  return area.width > 0 && area.height > 0 ? area : undefined;
}

/**
 * Shows `shown` alone of `views`, over `area` with the frame's corner radius and zoom factor; every other view hides. True
 * when a view that hid held keyboard focus, which a hidden view keeps, so the owner moves it.
 */
export function layViews(views: readonly WebContentsView[], shown: { readonly view: WebContentsView; readonly area: Rectangle; readonly radius: number; readonly zoomFactor: number } | undefined): boolean {
  let lostFocus = false;
  for (const view of views) {
    const visible = view === shown?.view;
    if (visible) {
      view.setBounds(shown.area);
      view.setBorderRadius(shown.radius);
      view.webContents.setZoomFactor(shown.zoomFactor);
    }
    if (view.getVisible() === visible) continue;
    lostFocus ||= !visible && view.webContents.isFocused();
    view.setVisible(visible);
  }
  return lostFocus;
}
