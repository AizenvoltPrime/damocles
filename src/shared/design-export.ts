// What the design export dialog and main both name a design's sizes by (docs/design-mode.md "Export and import").

export type DesignSizeClass = 'phone' | 'tablet' | 'desktop';

/** A size's device class by its width in CSS px, on the bands designs lay out for: under 640 a phone, under 1024 a tablet. */
export function designSizeClass(width: number): DesignSizeClass {
  if (width < 640) return 'phone';
  return width < 1024 ? 'tablet' : 'desktop';
}
