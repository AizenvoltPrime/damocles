import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readManifest, updateManifest } from '../design-files';
import { readInventory, updateInventory } from '../inventory';

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});
function tempFolder(): string {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'design-writes-'));
  folders.push(folder);
  return folder;
}

describe('design write lanes (D65)', () => {
  it('lands all of 20 concurrent manifest updates, each reading what the last wrote (acceptance)', async () => {
    const folder = tempFolder();
    await Promise.all(Array.from({ length: 20 }, (_, i) => updateManifest(folder, 'contacts-abcd1234.design', (current) => ({
      ...current,
      screens: [...current.screens, { id: `S${i}`, file: `screens/S${i}.html`, contentHash: 'h', check: { errors: 0, warnings: [] } }],
    }))));
    expect((await readManifest(folder, 'contacts-abcd1234.design')).screens.map((screen) => screen.id).sort()).toEqual(Array.from({ length: 20 }, (_, i) => `S${i}`).sort());
  });

  it('serializes the inventory and the manifest of one folder in one lane', async () => {
    const folder = tempFolder();
    const order: string[] = [];
    await Promise.all([
      updateInventory(folder, (current) => {
        order.push('inventory');
        return { ...current, stack: 'Vue' };
      }),
      updateManifest(folder, 'contacts-abcd1234.design', (current) => {
        order.push('manifest');
        return current;
      }),
    ]);
    expect(order).toEqual(['inventory', 'manifest']);
    expect((await readInventory(folder)).stack).toBe('Vue');
  });
});
