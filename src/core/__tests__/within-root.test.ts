import { describe, expect, it } from 'vitest';
import { isWithinRoot } from '../within-root';

const ROOT = process.platform === 'win32' ? 'C:\\work\\app' : '/work/app';
const below = (...segments: string[]): string => [ROOT, ...segments].join(process.platform === 'win32' ? '\\' : '/');

describe('isWithinRoot', () => {
  it('holds the root itself and what lies below it, and no sibling whose name starts with the root\'s', () => {
    expect(isWithinRoot(ROOT, ROOT)).toBe(true);
    expect(isWithinRoot(below('src', 'a.ts'), ROOT)).toBe(true);
    expect(isWithinRoot(`${ROOT}-other`, ROOT)).toBe(false);
    expect(isWithinRoot(`${ROOT}-other/a.ts`, ROOT)).toBe(false);
  });

  it('ignores case on Windows alone', () => {
    expect(isWithinRoot(below('src').toUpperCase(), ROOT)).toBe(process.platform === 'win32');
  });

  it('reads either separator', () => {
    expect(isWithinRoot(below('src', 'a.ts').replace(/\\/g, '/'), ROOT)).toBe(true);
  });
});
