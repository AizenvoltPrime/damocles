import { shallowReactive } from 'vue';
import type { DamoclesShellApi, ShellPlatform, ShellProject, ReopenInWslResult } from '../../preload/shell-channels';
import type { WslDistroInfo } from '../../preload/overlay-channels';
import { visibleText } from '@shared/visible-text';
import { wslVersionName } from '../overlay/connect-text';

type Translate = (key: string, values?: Record<string, unknown>) => string;

/** The distro a local project's Reopen in WSL notice names, while the notice was not dismissed and the folder is there. */
export function wslNoticeDistro(project: Pick<ShellProject, 'authority' | 'wsl' | 'wslNoticeDismissed' | 'presence'>): string | undefined {
  if (project.authority.kind !== 'local' || project.wslNoticeDismissed || project.presence) return undefined;
  return project.wsl?.distro;
}

// the drive paths main maps through wslpath (reopen-in-wsl.ts isWindowsDrivePath)
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:\\/;

/** Whether a project offers Reopen in WSL... in its menu: a local folder on a Windows drive, on Windows. */
export function offersReopenInWsl(project: Pick<ShellProject, 'authority' | 'fsPath' | 'wsl'>, platform: ShellPlatform): boolean {
  return platform === 'win32' && project.authority.kind === 'local' && project.wsl === undefined && WINDOWS_DRIVE_PATH.test(project.fsPath);
}

/** A distro as the Reopen in WSL... pick describes it: "Running · Default · WSL 1". */
export function distroHint(distro: WslDistroInfo, t: Translate): string {
  return [
    t(`remote.distro.state.${distro.state}`),
    ...(distro.isDefault ? [t('remote.distro.default')] : []),
    ...(distro.version === 1 ? [wslVersionName(1)] : []),
  ].join(' · ');
}

/** A refused reopen in the user's language; wslpath's own text follows its failure, since it says what was wrong. */
export function reopenFailureText(result: Extract<ReopenInWslResult, { ok: false }>, names: { readonly name: string; readonly distro: string }, t: Translate): string {
  const text = t(`wsl.failure.${result.code}`, names);
  return result.code === 'wslpathFailed' && result.message !== undefined && result.message !== '' ? `${text} ${visibleText(result.message)}` : text;
}

export interface WslReopening {
  readonly name: string;
  readonly distro: string;
  // the rail's menu shows its reopen as a notice of its own; the WSL notice's button shows it
  readonly from: 'menu' | 'notice';
}

/** Why the WSL notice's last reopen or dismissal failed. */
export type WslNoticeFailure = Extract<ReopenInWslResult, { ok: false }> | { readonly ok: false; readonly code: 'dismissFailed' };

/**
 * The sidebar's reopens in WSL, by project key, which the rail's menu and the WSL notice share: one reopen of a project at a
 * time, and the notice's failure kept while the notices card shows another notice. main toasts a rejected reopen.
 */
export interface WslReopens {
  readonly reopening: ReadonlyMap<string, WslReopening>;
  readonly failures: ReadonlyMap<string, WslNoticeFailure>;
  // undefined: one is under way already, or main rejected it
  reopen(project: { readonly key: string; readonly name: string }, distro: string, options: { readonly picked: boolean; readonly from: WslReopening['from'] }): Promise<ReopenInWslResult | undefined>;
  dismiss(projectKey: string): Promise<void>;
}

export function createWslReopens(api: Pick<DamoclesShellApi, 'reopenInWsl' | 'dismissWslNotice'>): WslReopens {
  const reopening = shallowReactive(new Map<string, WslReopening>());
  const failures = shallowReactive(new Map<string, WslNoticeFailure>());
  return {
    reopening,
    failures,
    async reopen(project, distro, { picked, from }) {
      if (reopening.has(project.key)) return undefined;
      reopening.set(project.key, { name: project.name, distro, from });
      if (from === 'notice') failures.delete(project.key);
      try {
        const result = await (picked ? api.reopenInWsl(project.key, distro) : api.reopenInWsl(project.key));
        if (from === 'notice' && !result.ok) failures.set(project.key, result);
        return result;
      } catch (error) {
        console.error('[wsl] reopening the folder in WSL failed', error);
        return undefined;
      } finally {
        reopening.delete(project.key);
      }
    },
    async dismiss(projectKey) {
      failures.delete(projectKey);
      try {
        await api.dismissWslNotice(projectKey);
      } catch (error) {
        console.error('[wsl] hiding the notice failed', error);
        failures.set(projectKey, { ok: false, code: 'dismissFailed' });
      }
    },
  };
}
