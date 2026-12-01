import { describe, expect, it } from 'vitest';
import { localShareFolder, localShareFolderLater } from '../net-shares';

describe.runIf(process.platform === 'win32')('localShareFolder (win32)', () => {
  it('gives the folder a drive\'s admin share holds, and no folder for a share that holds no files or does not exist', (ctx) => {
    const drive = (process.env['SystemDrive'] ?? 'C:').toUpperCase();
    const admin = localShareFolder(`${drive[0]}$`);
    if ('failed' in admin) ctx.skip(`this computer does not answer for its admin shares (${admin.failed}); the Server service may be off`);
    expect(admin).toEqual({ folder: `${drive}\\` });
    expect(localShareFolder('IPC$')).toEqual({ missing: true });
    expect(localShareFolder('damocles-no-such-share')).toEqual({ missing: true });
  });

  it('answers off the calling thread what it answers on it', async () => {
    const drive = (process.env['SystemDrive'] ?? 'C:').toUpperCase();
    for (const name of [`${drive[0]}$`, 'IPC$', 'damocles-no-such-share']) expect(await localShareFolderLater(name)).toEqual(localShareFolder(name));
  });
});
