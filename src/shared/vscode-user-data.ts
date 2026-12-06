// VS Code's default user data folders, best effort: by the platform's app data folder and by the environment variables its
// getDefaultUserDataPath reads (src/vs/platform/environment/node/userDataPath.ts), and the stores in one that hold its secrets.
import * as path from 'node:path';

/** The `nameShort` of VS Code's stable and Insiders builds, which names each one's default user data folder in the app data folder. */
export const VS_CODE_APP_NAMES: readonly string[] = ['Code', 'Code - Insiders'];

/**
 * The app data folders VS Code's getDefaultUserDataPath takes from `env`, each where absolute: `VSCODE_APPDATA` on every platform
 * and `APPDATA` on Windows. A VS Code started with one set keeps its user data there, whatever folder this process's host uses.
 */
export function vsCodeAppDataFromEnv(env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform): string[] {
  const named = [env['VSCODE_APPDATA'], ...(platform === 'win32' ? [env['APPDATA']] : [])];
  return named.filter((folder): folder is string => folder !== undefined && path.isAbsolute(folder));
}

/**
 * The secret stores of the VS Code user data folder `userData`, whose `User` folder is `user`: SecretStorage's database
 * (`<user>/globalStorage/state.vscdb`) and `Local State`, which holds the key the secrets are encrypted with, each with the names
 * beside it; and `<user>/workspaceStorage`, whole, where each folder's state database lies.
 */
export function vsCodeSecretStoresIn(userData: string, user: string = path.join(userData, 'User')): { readonly stores: readonly string[]; readonly folders: readonly string[] } {
  return { stores: [path.join(user, 'globalStorage', 'state.vscdb'), path.join(userData, 'Local State')], folders: [path.join(user, 'workspaceStorage')] };
}
