import { codeEditor, editorShows, editorTab } from '../desktop/support/editor';
import { allowDesignWidths, showTheme, THEMES, windowShot } from '../desktop/support/screenshots';
import { setContentSize } from '../desktop/support/settings';
import { overlayPage, shellPage } from '../desktop/support/shell';
import { answerDialogs } from '../desktop/support/ui';
import { connectDialogClosed, hostCard, openConnect, openInBrowser } from './support/connect-ui';
import { newPassword, usePasswords } from './support/credentials';
import { shutdownHostDaemon } from './support/daemon-teardown';
import { connectAnswering } from './support/host-settings-ui';
import { addHost, expect, remoteEnv, test } from './support/remote';
import { TARGET_HOME } from './support/sshd';

// Visual parity captures of S10, Show log after a failed passwordless check, at the design's 768 and 1280 px in Dark and Light.
test('Show log after a home other users can write', async ({ foreground: _foreground, launch, mirror, ssh, sshd }, testInfo) => {
  test.setTimeout(600_000);
  const fixture = await sshd('dev-box', { config: ['PreferredAuthentications publickey,password'] });
  const password = newPassword();
  await usePasswords(fixture, { dev: password });
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  await answerDialogs(app, { 'on dev-box?': 'Trust Folder' });
  const hostId = await addHost(app, { alias: 'dev-box', name: 'dev-box' });
  const connect = await openConnect(app);
  await connectAnswering(app, connect, hostId, () => hostCard(connect, 'dev-box').click(), { "dev@127.0.0.1's password:": { answer: password } });
  await openInBrowser(connect, 'dev-box', '/srv/app');
  await fixture.sh(`chmod 0777 ${TARGET_HOME}`);

  const overlay = await overlayPage(app);
  await openConnect(app);
  await overlay.getByRole('button', { name: 'Details for dev-box', exact: true }).click();
  const card = overlay.getByTestId('host-card');
  await card.getByRole('button', { name: 'Set up passwordless login', exact: true }).click();
  const failure = card.getByTestId('passwordless-failure');
  await expect(failure).toHaveAttribute('data-code', 'unsafeWritable', { timeout: 120_000 });
  await failure.getByRole('button', { name: 'Show log', exact: true }).click();
  await connectDialogClosed(overlay);

  const shell = await shellPage(app);
  // the daemon's log opens after the ssh output and takes the selection
  await editorTab(shell, 'dev-box: ssh output').click();
  await editorShows(shell, 'Set up passwordless login');
  await expect(codeEditor(shell).locator('.view-line', { hasText: 'so sshd ignores keys under it.' })).toBeVisible();
  await allowDesignWidths(app);
  for (const width of [768, 1280]) {
    await setContentSize(app, width, 700);
    for (const theme of THEMES) {
      await showTheme(app, shell, theme);
      await windowShot(app, testInfo, `S10-default-en-${width}-${theme}`);
    }
  }
  await shutdownHostDaemon(app, hostId, fixture);
});
