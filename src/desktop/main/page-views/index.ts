// The sandboxed page views main lays beside a chat: design previews and artifact pages (docs/invariants.md D79 to D81).
export { buildPageView, newViewToken, type PageViewOptions } from './page-view';
export { evictedViews, MAX_LIVE_PAGE_VIEWS } from './live-views';
export { frameArea, layViews, type ViewFrame } from './view-frame';
export { captureLastFrame, lastFrameOf, presentedImage, type LastFrame } from './last-frame';
export { pageRequestPath } from './request-path';
export { replaceThemeSheet, type InsertedSheet } from './theme-sheet';
