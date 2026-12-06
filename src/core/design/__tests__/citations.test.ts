import { describe, expect, it } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import { IMPORT_ASSET_PATH_REFUSAL, importAssetProjectPath } from '../citations';

const cwd = path.join(os.tmpdir(), 'proj');

describe("ImportAsset's project path", () => {
  it('names the one file below the working folder that the tool, the gate and the Read rules all open', () => {
    expect(importAssetProjectPath('img/logo.png', cwd)).toBe(path.join(cwd, 'img', 'logo.png'));
    expect(importAssetProjectPath('./logo.png', cwd)).toBe(path.join(cwd, 'logo.png'));
    // only `~` alone or before a separator is the home
    expect(importAssetProjectPath('~logo.png', cwd)).toBe(path.join(cwd, '~logo.png'));
  });

  // on Windows `C:x.png` resolves on drive C's folder, while the tool's join opens the `x.png` stream of a file named `C`
  it('refuses a drive or a stream, which the readers would open as different files', () => {
    for (const written of ['C:x.png', 'c:img/x.png', 'img/x.png:hidden', 'a:b.png', '~/logo.png', '@logo.png', ' logo.png', 'file:///x.png']) {
      expect(importAssetProjectPath(written, cwd), written).toBeUndefined();
    }
  });

  it('says what it refuses, as the rule refuses it', () => {
    expect(IMPORT_ASSET_PATH_REFUSAL).toBe("ImportAsset's path names a project file relative to the working folder, written as it is named: no space around it, no leading @ or ~/, no URL, no drive and no :, and / between folders. Name a file outside the project with file.");
  });
});
