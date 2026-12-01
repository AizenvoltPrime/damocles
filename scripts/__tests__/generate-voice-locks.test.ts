import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  expectedLocks,
  inputsDigest,
  LOCK_DIR,
  lockPins,
  lockProblems,
  readInputs,
  readLockDigest,
  requirementLines,
} from '../generate-voice-locks.ts';
import { packagesLockName } from '../../src/core/voice/runtime/runtime-locks.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const readLock = (name: string): string => readFileSync(join(LOCK_DIR, name), 'utf8');
const normalized = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, '-');
const nameOf = (requirement: string): string => normalized(/^[A-Za-z0-9][A-Za-z0-9._-]*/.exec(requirement)![0]);

// One lock entry: the `name==version` line and its continuation lines, up to the next entry.
function entries(lock: string): string[] {
  return lock.split(/\n(?=[A-Za-z0-9])/).filter((entry) => /^[A-Za-z0-9]/.test(entry));
}

describe('voice runtime locks', () => {
  it('are each resolved from the current requirements files and variant matrix, with no lock missing or left over', () => {
    expect(lockProblems(), 'Run: npm run generate:voice-locks').toEqual([]);
  });

  it('read as stale after any change to a requirements file', () => {
    const inputs = readInputs();
    const digest = inputsDigest(inputs);
    for (const name of Object.keys(inputs)) {
      expect(inputsDigest({ ...inputs, [name]: `${inputs[name]}x==1\n` }), name).not.toBe(digest);
    }
    expect(inputsDigest({ ...inputs, 'requirements-cu118.txt': 'x==1\n' })).not.toBe(digest);
    expect(readLockDigest(readLock(expectedLocks()[0]!.name))).toBe(digest);
  });

  it('pin every package to one version with its hashes, and carry no pip option', () => {
    for (const { name } of expectedLocks()) {
      const lock = readLock(name);
      expect(lock, name).not.toMatch(/^\s*-(?!-hash=sha256:)/m);
      for (const entry of entries(lock)) {
        expect(entry, name).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*==[^\s\\]+ \\\n/);
        expect(entry, name).toMatch(/--hash=sha256:[0-9a-f]{64}/);
      }
    }
  });

  it('hold every requirement of their inputs, and build tools at the packages lock\'s versions', () => {
    const inputs = readInputs();
    const build = requirementLines(inputs['requirements-build.txt']!).map(nameOf);
    const torchVersion = requirementLines(inputs['requirements.txt']!).find((line) => nameOf(line) === 'torch')!.split('==')[1];
    for (const lock of expectedLocks()) {
      const pins = lockPins(readLock(lock.name));
      const pinned = new Set(pins.map(nameOf));
      if (lock.kind === 'build') {
        for (const name of build) expect(pinned.has(name), `${lock.name}: ${name}`).toBe(true);
        const packages = new Set(lockPins(readLock(packagesLockName(lock.variant))));
        for (const pin of pins) expect(packages.has(pin), `${lock.name}: ${pin}`).toBe(true);
        continue;
      }
      const extra = inputs[`requirements-${lock.variant.channel}.txt`];
      const wanted = [...requirementLines(inputs['requirements.txt']!), ...(extra !== undefined ? requirementLines(extra) : [])].map(nameOf);
      for (const name of [...wanted, ...build]) expect(pinned.has(name), `${lock.name}: ${name}`).toBe(true);
      // The channel's own build, from the PyTorch index; its macOS wheels carry no local version.
      const torch = pins.find((pin) => pin.startsWith('torch=='));
      expect(torch, lock.name).toBe(`torch==${torchVersion}${lock.variant.pbsTriple === 'aarch64-apple-darwin' ? '' : `+${lock.variant.channel}`}`);
      expect(pinned.has('cuda-python'), lock.name).toBe(lock.variant.channel === 'cu121');
    }
  });

  it('are pinned to LF in .gitattributes', () => {
    const attributes = readFileSync(join(ROOT, '.gitattributes'), 'utf8').split(/\r?\n/);
    expect(attributes).toContain('python/damocles_voice_sidecar/locks/*.txt text eol=lf');
  });
});
