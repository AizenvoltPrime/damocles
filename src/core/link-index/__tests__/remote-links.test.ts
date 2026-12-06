import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterAll, describe, expect, it } from 'vitest';
import { remoteNameReader } from '../remote-links';

// A worker whose first read blocks its thread for `firstMs`, as a call on a mount that stalls and recovers, and whose reads answer that the name is no link.
const stalling = (firstMs: number): (() => Worker) => () => new Worker(`
const { parentPort } = require('node:worker_threads');
let first = true;
parentPort.on('message', ({ id }) => {
  if (first) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${firstMs});
  first = false;
  parentPort.postMessage({ id, code: 'EINVAL' });
});
`, { eval: true });

describe('the reader of names on another computer\'s mount', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'remote-links-')));
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it.skipIf(process.platform === 'win32')('reads a link\'s text, a name that is no link, and a missing name, on a worker of its own', async () => {
    const folder = path.join(root, 'folder');
    fs.mkdirSync(folder);
    fs.symlinkSync('/elsewhere/target', path.join(root, 'link'));
    const read = remoteNameReader();
    expect(await read(path.join(root, 'link'))).toEqual({ link: '/elsewhere/target' });
    expect(await read(folder)).toEqual({ plain: true });
    expect(await read(path.join(root, 'missing', 'below'))).toEqual({ missing: true });
  });

  it('rejects a read past its deadline with every read behind it, rejects later reads at once, and reads again once the worker answers', async () => {
    let started = 0;
    const read = remoteNameReader(50, () => (started++, stalling(300)()));
    const first = read('/nfs/a');
    const queued = read('/nfs/b');
    await expect(first).rejects.toThrow('did not answer within 50 ms');
    await expect(queued).rejects.toThrow('did not answer within 50 ms');
    const at = performance.now();
    await expect(read('/nfs/c')).rejects.toThrow('has not answered');
    expect(performance.now() - at).toBeLessThan(20);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await read('/nfs/d')).toEqual({ plain: true });
    expect(started).toBe(1);
  });

  it('rejects a read whose failure says nothing of the name', async () => {
    const read = remoteNameReader(1000, () => new Worker(`
const { parentPort } = require('node:worker_threads');
parentPort.on('message', ({ id }) => parentPort.postMessage({ id, code: 'EIO' }));
`, { eval: true }));
    await expect(read('/nfs/a')).rejects.toThrow('readlink(/nfs/a) failed: EIO');
  });
});
