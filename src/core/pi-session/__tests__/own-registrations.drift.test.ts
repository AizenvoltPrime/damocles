import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const CORE = path.resolve(__dirname, '../..');

// A package's registrations pi-runtime re-applies on a hot reload: these are the package's own, so they stay unmarked.
const PACKAGE_REREGISTRATIONS = new Set([
  'pi-session/pi-runtime.ts: modelRuntime.registerProvider(name, config)',
  'pi-session/pi-runtime.ts: modelRuntime.registerNativeProvider(provider)',
]);

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

// An unmarked registration reads as a host package's, so on a daemon's core the device's credential would stop serving it.
describe('the providers Damocles registers with pi', () => {
  it('are each marked as its own', () => {
    const unmarked: string[] = [];
    const exempt = new Set<string>();
    let marked = 0;
    for (const file of sources(CORE)) {
      const relative = path.relative(CORE, file).split(path.sep).join('/');
      if (relative === 'pi-session/package-registrations.ts') continue;
      const text = fs.readFileSync(file, 'utf8');
      for (const match of text.matchAll(/[\w.]+\.register(?:Native)?Provider\(([^\n]*)/g)) {
        const call = match[0].replace(/;\s*$/, '');
        if (/^\s*(?:[\w.'"`]+,\s*)?ownRegistration\(/.test(match[1]!)) {
          marked++;
          continue;
        }
        if (PACKAGE_REREGISTRATIONS.has(`${relative}: ${call}`)) {
          exempt.add(`${relative}: ${call}`);
          continue;
        }
        unmarked.push(`${relative}: ${call}`);
      }
    }
    expect(unmarked).toEqual([]);
    expect(exempt).toEqual(PACKAGE_REREGISTRATIONS);
    expect(marked).toBeGreaterThan(0);
  });
});
