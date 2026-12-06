import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { installFakePlatform } from '../../../__mocks__/fake-platform';
import { isUncarried } from '../uncarried';

const UNCARRIED = [
  '.vscode/settings.json', 'assets/.vscode/settings.json', '.claude/settings.json', '.CLAUDE/Settings.json', '.damocles/hooks.json', '.damocles/hooks.json.',
  '.damocles/hooks.json::$DATA', 'a/.mcp.json', '.pi/settings.json', '.pi/extensions/x.ts', '.git/config', '.GIT/HEAD',
];
const CARRIED = ['index.html', 'assets/settings.json', 'vscode/settings.json', 'assets/.vscode/launch.json', 'assets/mcp.json', 'screens/S1.html'];

describe('the files no bundle carries', () => {
  it('are the same on every host: with and without a host that adds its own settings files, in any case and spelling Windows opens', () => {
    const verdicts = (): Record<string, boolean> => Object.fromEntries([...UNCARRIED, ...CARRIED].map((name) => [name, isUncarried(name)]));
    const expected = Object.fromEntries([...UNCARRIED.map((name) => [name, true]), ...CARRIED.map((name) => [name, false])]);
    installFakePlatform({});
    expect(verdicts()).toEqual(expected);
    installFakePlatform({ hostPermissionSettings: (folder) => [path.join(folder, '.vscode', 'settings.json'), path.join(path.sep, 'vscode-user', 'settings.json')] });
    expect(verdicts()).toEqual(expected);
  });
});
