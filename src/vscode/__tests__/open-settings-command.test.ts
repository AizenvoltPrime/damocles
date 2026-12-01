import { describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { OPEN_SETTINGS_COMMAND, registerOpenSettingsCommand } from '../open-settings-command';

function register() {
  const registerCommand = vi.spyOn(vscode.commands, 'registerCommand');
  const open = vi.fn(async () => {});
  registerOpenSettingsCommand(open);
  const [id, handler] = registerCommand.mock.calls.at(-1)!;
  registerCommand.mockRestore();
  return { id, run: handler as (...args: unknown[]) => Promise<void>, open };
}

describe('Damocles: Open Settings', () => {
  it('opens the section a settings link names', async () => {
    const { id, run, open } = register();
    expect(id).toBe(OPEN_SETTINGS_COMMAND);
    await run('teams');
    expect(open).toHaveBeenCalledWith('teams');
  });

  // A command URI's arguments are whatever its link wrote, so only a known section id reaches the settings.
  it('opens the default section for no argument or one that is not a section id', async () => {
    const { run, open } = register();
    for (const arg of [undefined, 'nope', { section: 'teams' }, ['accounts'], 42]) await run(arg);
    expect(open.mock.calls).toEqual([[undefined], [undefined], [undefined], [undefined], [undefined]]);
  });
});
