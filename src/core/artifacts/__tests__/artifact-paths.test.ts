import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { DAMOCLES_ARTIFACTS_DIR } from '../../paths';
import { CASELESS } from '../../name-case';
import { agentArtifactFileOf, artifactFolderOf, artifactIdOf, isAgentArtifactRelative, isArtifactFolderInPlace, isInArtifactsFolder } from '../artifact-paths';

const CHAT = '0190a0b1-0000-7000-8000-000000000001';
const OTHER = '0190a0b1-0000-7000-8000-000000000002';
const FOLDER = artifactFolderOf(`${CHAT}.dashboard`);
const OUTSIDE = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-paths-')));

const canLink = (() => {
  const probe = path.join(OUTSIDE, 'link-probe');
  try {
    fs.symlinkSync(OUTSIDE, probe, 'junction');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
})();

beforeEach(() => {
  fs.rmSync(DAMOCLES_ARTIFACTS_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(FOLDER, 'assets'), { recursive: true });
});
afterAll(() => {
  fs.rmSync(DAMOCLES_ARTIFACTS_DIR, { recursive: true, force: true });
  fs.rmSync(OUTSIDE, { recursive: true, force: true });
});

describe('artifact folder ids', () => {
  it('maps <chat id>.<name> to its folder and refuses any other id', () => {
    expect(FOLDER).toBe(path.join(DAMOCLES_ARTIFACTS_DIR, CHAT, 'dashboard'));
    for (const bad of ['dashboard', `${CHAT}.Dashboard`, `${CHAT}.con`, `${CHAT}..x`, `../x.y`, `${CHAT}.a/b`]) expect(() => artifactFolderOf(bad), bad).toThrow('Not an artifact id');
  });
});

describe('the files a write tool writes', () => {
  it('takes index.html and 1 to 4 segments below assets/, dot-leading names included', () => {
    for (const ok of ['index.html', 'assets/app.js', 'assets/a/b/c/d.png', 'assets/lib/chart.umd.js', 'assets/.well-known/x.json', 'assets/.x']) expect(isAgentArtifactRelative(ok), ok).toBe(true);
  });

  it('folds ASCII case only where the file system compares names without it', () => {
    for (const spelled of ['INDEX.HTML', 'Assets/a/b/c/d.png']) expect(isAgentArtifactRelative(spelled), spelled).toBe(CASELESS);
  });

  it('refuses core files, deeper assets, empty and dot segments and names Windows resolves elsewhere', () => {
    for (const bad of ['meta.json', 'state.json', 'thumbnail.jpg', 'versions/v1.json', 'assets', 'assets/a/b/c/d/e.js', 'index.htm', 'other.html', 'assets//x.js', 'assets/./x.js', 'assets/../meta.json',
      'index.html.', 'index.html ', 'index.html:stream', 'assets/con.js', 'assets/x?.js', 'assets/a\u0001.js', 'ındex.html',
      // Windows reads a backslash as a separator, so this segment climbs out of the artifact
      'assets/a\\b.js', 'assets/..\\..\\..\\Startup\\x.cmd']) {
      expect(isAgentArtifactRelative(bad), bad).toBe(false);
    }
  });
});

describe('agentArtifactFileOf', () => {
  it('names no artifact for a path outside the artifacts folder', () => {
    expect(agentArtifactFileOf(path.join(OUTSIDE, 'index.html'))).toBeUndefined();
    expect(isInArtifactsFolder(path.join(OUTSIDE, 'index.html'))).toBe(false);
  });

  it('names the artifact of an agent file of an artifact folder', () => {
    expect(agentArtifactFileOf(path.join(FOLDER, 'index.html'))).toEqual({ artifactId: `${CHAT}.dashboard`, relPath: 'index.html' });
    expect(agentArtifactFileOf(path.join(FOLDER, 'assets', 'x', 'y.js'))).toEqual({ artifactId: `${CHAT}.dashboard`, relPath: 'assets/x/y.js' });
    expect(agentArtifactFileOf(path.join(DAMOCLES_ARTIFACTS_DIR, OTHER, 'new-one', 'index.html'))).toEqual({ artifactId: `${OTHER}.new-one`, relPath: 'index.html' });
  });

  it('refuses the folder itself, a chat folder\'s entries, a bad name and every core file', () => {
    for (const bad of [path.join(DAMOCLES_ARTIFACTS_DIR, 'x.html'), path.join(DAMOCLES_ARTIFACTS_DIR, CHAT, 'index.html'), path.join(DAMOCLES_ARTIFACTS_DIR, CHAT, 'Upper', 'index.html'),
      path.join(DAMOCLES_ARTIFACTS_DIR, CHAT, 'dashboard.lock', 'index.html'), path.join(FOLDER, 'meta.json'), path.join(FOLDER, 'META.JSON'), path.join(FOLDER, 'state.json'), path.join(FOLDER, 'thumbnail.jpg'),
      path.join(FOLDER, 'versions', 'objects', 'abc'), path.join(DAMOCLES_ARTIFACTS_DIR, 'a.b', 'name', 'index.html')]) {
      expect(isInArtifactsFolder(bad), bad).toBe(true);
      expect(agentArtifactFileOf(bad), bad).toBeUndefined();
    }
  });

  it('refuses a file with another hard link', () => {
    fs.writeFileSync(path.join(OUTSIDE, 'secret.txt'), 'x');
    fs.linkSync(path.join(OUTSIDE, 'secret.txt'), path.join(FOLDER, 'index.html'));
    expect(agentArtifactFileOf(path.join(FOLDER, 'index.html'))).toBeUndefined();
  });

  it.runIf(canLink)('refuses a link out of the folder and a link into another artifact or a core file, on the spelled and canonical paths', () => {
    fs.symlinkSync(OUTSIDE, path.join(FOLDER, 'assets', 'out'), 'junction');
    expect(agentArtifactFileOf(path.join(FOLDER, 'assets', 'out', 'x.js'))).toBeUndefined();
    const other = artifactFolderOf(`${OTHER}.chart`);
    fs.mkdirSync(path.join(other, 'assets'), { recursive: true });
    fs.symlinkSync(other, path.join(FOLDER, 'assets', 'other'), 'junction');
    expect(agentArtifactFileOf(path.join(FOLDER, 'assets', 'other', 'index.html'))).toBeUndefined();
    fs.symlinkSync(FOLDER, path.join(OUTSIDE, 'into'), 'junction');
    for (const into of [path.join(OUTSIDE, 'into', 'meta.json'), path.join(OUTSIDE, 'into', 'index.html')]) {
      expect(isInArtifactsFolder(into), into).toBe(true);
      expect(agentArtifactFileOf(into), into).toBeUndefined();
    }
  });

  it.runIf(canLink)('tells an artifact folder in place from one a link leads elsewhere', () => {
    expect(isArtifactFolderInPlace(`${CHAT}.dashboard`)).toBe(true);
    expect(isArtifactFolderInPlace(`${CHAT}.not-yet`)).toBe(true);
    fs.symlinkSync(OUTSIDE, path.join(DAMOCLES_ARTIFACTS_DIR, CHAT, 'linked'), 'junction');
    expect(isArtifactFolderInPlace(`${CHAT}.linked`)).toBe(false);
  });
});

describe('artifactIdOf', () => {
  it('names an artifact by its id, or by a path of its folder or a file in it against the working folder', () => {
    expect(artifactIdOf(`${CHAT}.dashboard`, OTHER, OUTSIDE)).toBe(`${CHAT}.dashboard`);
    expect(artifactIdOf(path.join(FOLDER, 'index.html'), OTHER, OUTSIDE)).toBe(`${CHAT}.dashboard`);
    expect(artifactIdOf(path.join(CHAT, 'dashboard'), OTHER, DAMOCLES_ARTIFACTS_DIR)).toBe(`${CHAT}.dashboard`);
    for (const none of [path.join(OUTSIDE, 'index.html'), DAMOCLES_ARTIFACTS_DIR, path.join(DAMOCLES_ARTIFACTS_DIR, CHAT), 'dashboard']) expect(artifactIdOf(none, undefined, OUTSIDE), none).toBeUndefined();
  });

  it("names an artifact of the chat's own folder by its bare name, and reads anything else that is no name as a path", () => {
    expect(artifactIdOf('dashboard', CHAT, OUTSIDE)).toBe(`${CHAT}.dashboard`);
    expect(artifactIdOf('dashboard', OTHER, OUTSIDE)).toBe(`${OTHER}.dashboard`);
    // a bare name never resolves against the working folder, even one in another chat's artifacts folder
    expect(artifactIdOf('dashboard', CHAT, path.join(DAMOCLES_ARTIFACTS_DIR, OTHER))).toBe(`${CHAT}.dashboard`);
    for (const none of ['con', '-x', 'Dashboard', './dashboard', '..', 'dash/board']) expect(artifactIdOf(none, CHAT, OUTSIDE), none).toBeUndefined();
  });

  // the test home sits below os.tmpdir(), which Windows may spell with an 8.3 name
  it('names it by the artifacts folder as the file system spells it', () => {
    const real = fs.realpathSync.native(DAMOCLES_ARTIFACTS_DIR);
    expect(artifactIdOf(path.join(real, CHAT, 'dashboard', 'index.html'), OTHER, OUTSIDE)).toBe(`${CHAT}.dashboard`);
  });

  it.runIf(canLink)('names it through a link to the artifacts folder', () => {
    fs.symlinkSync(DAMOCLES_ARTIFACTS_DIR, path.join(OUTSIDE, 'linked-artifacts'), 'junction');
    expect(artifactIdOf(path.join(OUTSIDE, 'linked-artifacts', CHAT, 'dashboard', 'index.html'), OTHER, OUTSIDE)).toBe(`${CHAT}.dashboard`);
    fs.unlinkSync(path.join(OUTSIDE, 'linked-artifacts'));
  });
});
