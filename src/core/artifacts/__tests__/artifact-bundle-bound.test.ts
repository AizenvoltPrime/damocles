import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { englishText } from '../../../shared/localized-text';
import { DAMOCLES_ARTIFACTS_DIR } from '../../paths';
import { exportArtifactBundle } from '../artifact-bundle';
import { artifactFolderOf } from '../artifact-paths';
import { recordArtifactVersion, type ArtifactManifest } from '../artifact-versions';

// a bound small enough for a test to pass with a few files
vi.mock('../../bundles', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../bundles')>();
  return { ...real, BUNDLE_LIMITS: { ...real.BUNDLE_LIMITS, uncompressedBytes: 64 * 1024 } };
});

const CHAT = '0190a0b1-0000-7000-8000-000000000611';
const ID = `${CHAT}.big`;
const AUTHOR = { chatId: CHAT, chatTitle: 'Chat' };

beforeEach(() => {
  fs.rmSync(DAMOCLES_ARTIFACTS_DIR, { recursive: true, force: true });
});

describe('an export past the uncompressed bound', () => {
  it('is refused as soon as the objects read pass it, before the objects of later versions are read', async () => {
    const dir = artifactFolderOf(ID);
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), '<title>Big</title>');
    for (const name of ['a.bin', 'b.bin', 'c.bin']) {
      fs.writeFileSync(path.join(dir, 'assets', name), randomBytes(40 * 1024));
      await recordArtifactVersion(ID, AUTHOR, 'agent');
    }
    const v3 = JSON.parse(fs.readFileSync(path.join(dir, 'versions', 'v3.json'), 'utf8')) as ArtifactManifest;
    // an object read past the bound would fail its hash and fail the export
    fs.writeFileSync(path.join(dir, 'versions', 'objects', v3.files.find((file) => file.path === 'assets/c.bin')!.sha256), 'broken');
    const made = await exportArtifactBundle(ID, { includeState: false, appVersion: '3.7.0', now: 0 });
    expect(made && 'refused' in made ? englishText(made.refused) : made).toContain('hold more than a bundle carries');
  });
});
