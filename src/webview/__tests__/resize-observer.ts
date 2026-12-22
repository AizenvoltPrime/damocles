import { vi } from 'vitest';

export interface FakeResize {
  /** Reports `targets` to every live observer of them, one batch per observer, as ResizeObserver does in the frame after a change of layout. */
  resize(...targets: Element[]): void;
  /** The elements observed now, by observers not yet disconnected. */
  observed(): Element[];
  /** The options `target` is observed with, once per observer of it. */
  optionsOf(target: Element): Array<ResizeObserverOptions | undefined>;
}

/**
 * Replaces ResizeObserver with one the test drives; undo with vi.unstubAllGlobals(). Each observer reports what it was given
 * to observe in one batch in the next microtask, as the browser does in its next frame.
 */
export function installResizeObserver(): FakeResize {
  const live = new Set<FakeObserver>();
  const entryOf = (target: Element): ResizeObserverEntry =>
    ({ target, borderBoxSize: [{ blockSize: target.getBoundingClientRect().height, inlineSize: 100 }] }) as unknown as ResizeObserverEntry;

  class FakeObserver {
    readonly targets = new Map<Element, ResizeObserverOptions | undefined>();
    private readonly unreported = new Set<Element>();
    private readonly callback: ResizeObserverCallback;
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
      live.add(this);
    }
    observe(target: Element, options?: ResizeObserverOptions): void {
      this.targets.set(target, options);
      if (this.unreported.size === 0) queueMicrotask(() => this.report([...this.unreported]));
      this.unreported.add(target);
    }
    unobserve(target: Element): void {
      this.targets.delete(target);
      this.unreported.delete(target);
    }
    disconnect(): void {
      this.targets.clear();
      this.unreported.clear();
      live.delete(this);
    }
    report(targets: readonly Element[]): void {
      const own = targets.filter((target) => this.targets.has(target));
      for (const target of own) this.unreported.delete(target);
      if (own.length > 0) this.callback(own.map(entryOf), this as unknown as ResizeObserver);
    }
  }

  vi.stubGlobal('ResizeObserver', FakeObserver);
  return {
    resize(...targets: Element[]): void {
      for (const observer of [...live]) observer.report(targets);
    },
    observed: () => [...live].flatMap((observer) => [...observer.targets.keys()]),
    optionsOf: (target: Element) => [...live].filter((observer) => observer.targets.has(target)).map((observer) => observer.targets.get(target)),
  };
}
