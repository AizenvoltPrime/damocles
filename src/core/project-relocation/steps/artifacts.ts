// The `artifacts` step: each artifact's meta.json names its project by `folderKey`, so a moved project's artifacts are re-keyed to
// its new folder, each under its artifact's lock. It reads its progress from the files: a run again finds nothing left to change.
import { promises as fs, type Dirent } from 'node:fs';
import * as path from 'node:path';
import { pageFolderId } from '../../../shared/page-folder-id';
import { readArtifactMeta, updateArtifactProject } from '../../artifacts/artifact-meta';
import { artifactFolderOf } from '../../artifacts/artifact-paths';
import { DAMOCLES_ARTIFACTS_DIR } from '../../paths';
import { folderKey } from '../../workspace-folders/folder-key';
import type { RelocationFolder } from '../types';
import { STEP_DONE, type StepOutcome } from './outcome';

async function directories(dir: string): Promise<Dirent[]> {
  try {
    return (await fs.readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

/** Every artifact id below artifacts folder `root`. */
async function artifactIds(root: string): Promise<string[]> {
  const ids: string[] = [];
  for (const chat of await directories(root)) {
    for (const entry of await directories(path.join(root, chat.name))) {
      const artifactId = pageFolderId(chat.name, entry.name);
      if (artifactId !== undefined) ids.push(artifactId);
    }
  }
  return ids;
}

/**
 * `now`: where a project's new path is now, which a relocation after this one may have moved on. A merge's target already holds
 * its own artifacts, so a moved one takes the target's key as well. An artifact whose meta.json cannot be read is left as it is.
 */
export async function runArtifactsStep(folders: readonly RelocationFolder[], now: (to: string) => string, log: (line: string) => void): Promise<StepOutcome> {
  const projects = new Map(folders.filter((folder) => folder.kind === 'project').flatMap((folder) => {
    const to = now(folder.to);
    const project = { key: folderKey(to), path: to, name: path.basename(to) };
    return folderKey(folder.from) === project.key ? [] : [[folderKey(folder.from), project] as const];
  }));
  if (projects.size === 0) return STEP_DONE;
  for (const artifactId of await artifactIds(DAMOCLES_ARTIFACTS_DIR)) {
    const folder = artifactFolderOf(artifactId);
    const seen = await readArtifactMeta(folder);
    // read again under the lock, which a change of another process may have taken first
    if (seen.kind === 'meta' && !projects.has(seen.meta.project.key)) continue;
    const read = seen.kind === 'meta' ? await updateArtifactProject(folder, (current) => projects.get(current.project.key)) : seen;
    if (read.kind === 'invalid') log(`[ProjectRelocations] the meta.json of artifact ${artifactId} cannot be read, so its project stays`);
  }
  return STEP_DONE;
}
