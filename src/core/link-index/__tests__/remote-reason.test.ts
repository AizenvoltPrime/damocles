import { describe, expect, it } from 'vitest';
import { remoteReason } from '../link-index';

const failing = (code: string) => (): Promise<string> => Promise.reject(Object.assign(new Error(code), { code }));

describe.skipIf(process.platform !== 'linux')('remoteReason on Linux', () => {
  it('names a network mount the mount table lists', async () => {
    const table = '36 1 0:40 / /nfs rw - nfs4 server:/export rw\n';
    expect(await remoteReason('/nfs/u/.damocles', async () => table)).toBeDefined();
    expect(await remoteReason('/home/u', async () => table)).toBeUndefined();
  });

  it.each(['ENOENT', 'EACCES', 'EPERM'])('places a folder as local where the mount table is unreadable (%s)', async (code) => {
    expect(await remoteReason('/home/u', failing(code))).toBeUndefined();
  });

  it('rejects on any other failure to read the mount table', async () => {
    await expect(remoteReason('/home/u', failing('EIO'))).rejects.toThrow('EIO');
  });
});
