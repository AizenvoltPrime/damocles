// Stage 0 is the remote command ssh runs: fixed text carrying no user data, which reads an exact-length stage 1 from stdin
// without reading ahead, so the protocol can take stdin over once stage 1 hands it on.

import { WINDOWS_STAGE0_SCRIPT } from '../../../../core/private-home';
import { POSIX_STAGE0_SCRIPT } from '../../../../remote/stage0-script';
import type { WindowsShell } from '../../../preload/overlay-channels';

export { stageFrame as stage1Frame, WINDOWS_ADD_TYPE, WINDOWS_STAGE0_SCRIPT, WINDOWS_STDIO_SETUP } from '../../../../core/private-home';
export { POSIX_STAGE0_SCRIPT };

// The login shell runs this line (sh, bash, zsh, csh or fish), so it holds nothing but one single-quoted argument.
export const POSIX_STAGE0: string = `/bin/sh -c '${POSIX_STAGE0_SCRIPT}'`;

/**
 * Under cmd or a POSIX default shell Windows PowerShell starts by its absolute path, which only that shell's own spelling of
 * the Windows folder names (cmd searches the current folder and PATH for a bare name), and gets the script encoded; under
 * PowerShell the script is the command itself. No -ExecutionPolicy: it would set PSExecutionPolicyPreference before the script
 * could keep the session's own.
 */
export function windowsStage0(shell: WindowsShell): string {
  if (shell === 'powershell') return WINDOWS_STAGE0_SCRIPT;
  const encoded = Buffer.from(WINDOWS_STAGE0_SCRIPT, 'utf16le').toString('base64');
  const program = shell === 'posix' ? '"$SYSTEMROOT/System32/WindowsPowerShell/v1.0/powershell.exe"' : '%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  return `${program} -NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
}
