// Bundled by artifact-versions.cross-process.test.ts and forked; argv: <mode> <artifactId> <count> <resultFile> [tag]
// record: writes assets/<tag>-<n>.js and records a version, count times; state: sets count saved state keys one by one;
// restore: restores version <count>; prune: prunes versions older than the latest-but-one, count times.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { artifactFolderOf } from '../../artifact-paths';
import { artifactStateSet, flushArtifactStates } from '../../artifact-state';
import { pruneArtifactVersions, recordArtifactVersion, restoreArtifactVersion } from '../../artifact-versions';

const [mode, artifactId, countArg, resultFile, tag = 'child'] = process.argv.slice(2);
if (!mode || !artifactId || !countArg || !resultFile) throw new Error('usage: artifact-versions-child <mode> <artifactId> <count> <resultFile> [tag]');
const count = Number(countArg);
const author = { chatId: artifactId.split('.')[0]!, chatTitle: tag };
const allow = async (): Promise<void> => undefined;

async function run(): Promise<unknown> {
  const folder = artifactFolderOf(artifactId!);
  if (mode === 'record') {
    const versions: number[] = [];
    for (let at = 0; at < count; at++) {
      fs.writeFileSync(path.join(folder, 'assets', `${tag}-${at}.js`), `${tag} ${at}`);
      const record = await recordArtifactVersion(artifactId!, author, 'agent');
      if (!record) throw new Error(`record ${at} was refused`);
      if (record.recorded) versions.push(record.version);
    }
    return versions;
  }
  if (mode === 'state') {
    for (let at = 0; at < count; at++) await artifactStateSet(artifactId!, `key-${at}`, String(at), allow);
    await flushArtifactStates();
    return count;
  }
  if (mode === 'restore') return restoreArtifactVersion(artifactId!, count, author);
  if (mode === 'prune') {
    const results: unknown[] = [];
    for (let at = 0; at < count; at++) {
      const names = fs.existsSync(path.join(folder, 'versions')) ? fs.readdirSync(path.join(folder, 'versions')) : [];
      const latest = Math.max(0, ...names.flatMap((name) => /^v(\d+)\.json$/.exec(name)?.[1] ?? []).map(Number));
      if (latest >= 2) results.push(await pruneArtifactVersions(artifactId!, latest - 1));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return results;
  }
  throw new Error(`unknown mode ${mode}`);
}

// The parent sends 'go' to every child at once so they contend for the artifact's lock from the first call.
process.once('message', () => {
  run().then(
    (result) => {
      fs.writeFileSync(resultFile, JSON.stringify(result));
      process.exit(0);
    },
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      process.exit(1);
    },
  );
});
process.send!('ready');
