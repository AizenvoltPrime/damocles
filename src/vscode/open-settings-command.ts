import * as vscode from 'vscode';
import { isSettingsSectionId, type SettingsSectionId } from '../shared/settings-sections';

export const OPEN_SETTINGS_COMMAND = 'damocles.openSettings';

/**
 * Damocles: Open Settings. A settings description's link passes a section (`command:damocles.openSettings?["teams"]`); any
 * argument that is not a section id opens the settings where they open by default.
 */
export function registerOpenSettingsCommand(open: (section: SettingsSectionId | undefined) => Promise<void>): vscode.Disposable {
  return vscode.commands.registerCommand(OPEN_SETTINGS_COMMAND, (section: unknown) => open(isSettingsSectionId(section) ? section : undefined));
}
