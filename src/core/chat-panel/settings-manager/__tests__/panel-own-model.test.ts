import { describe, expect, it } from 'vitest';
import { SettingsManager } from '..';
import { installFakePlatform } from '../../../../__mocks__/fake-platform';
import type { PanelHost } from '../../../../platform/window-service';

const FOLDER = { key: '/repo', fsPath: '/repo', name: 'repo', label: 'repo', projectScope: true };
const HOST = {} as PanelHost;

function setup() {
  const platform = installFakePlatform({ settings: { user: { 'damocles.model': 'claude-opus-5-5' } } });
  const settings = new SettingsManager({ postMessage: () => undefined, platform, folders: () => [] });
  settings.initPanelModel('panel-1');
  // the session commits the configured default it started on
  settings.adoptSessionModel(HOST, 'panel-1', FOLDER, 'claude-opus-5-5', 1_000_000, true);
  return { settings, platform };
}

describe('the model a chat holds of its own', () => {
  it('is none for a chat on the default it took, after the default changed', async () => {
    const { settings, platform } = setup();
    await platform.settings.update('damocles.model', 'gpt-6-luna', 'user');
    expect(settings.panelSettingsSetup('panel-1')).toEqual({});
    expect(settings.newChatModel()).toBe('gpt-6-luna');
  });

  it('is the model the chat switched to, whatever the default becomes', async () => {
    const { settings, platform } = setup();
    settings.adoptSessionModel(HOST, 'panel-1', FOLDER, 'gpt-6.2-sol', 400_000, true);
    expect(settings.panelSettingsSetup('panel-1')).toEqual({ model: 'gpt-6.2-sol' });
    await platform.settings.update('damocles.model', 'gpt-6-luna', 'user');
    expect(settings.panelSettingsSetup('panel-1')).toEqual({ model: 'gpt-6.2-sol' });
  });

  it('starts a new chat on the factory default while damocles.model is unset', async () => {
    const { settings, platform } = setup();
    await platform.settings.update('damocles.model', undefined, 'user');
    expect(settings.newChatModel()).toBeUndefined();
  });

  it('is the default the chat took once it picked another and then that default again', async () => {
    const { settings, platform } = setup();
    await platform.settings.update('damocles.model', 'gpt-6-luna', 'user');
    settings.adoptSessionModel(HOST, 'panel-1', FOLDER, 'gpt-6.2-sol', 400_000, true);
    settings.adoptSessionModel(HOST, 'panel-1', FOLDER, 'claude-opus-5-5', 1_000_000, true);
    expect(settings.panelSettingsSetup('panel-1')).toEqual({ model: 'claude-opus-5-5' });
  });

  it('is none once the panel let go of its model, and the default it took with it', async () => {
    const { settings, platform } = setup();
    await platform.settings.update('damocles.model', 'gpt-6-luna', 'user');
    settings.cleanupPanelModel('panel-1');
    settings.adoptSessionModel(HOST, 'panel-1', FOLDER, 'claude-opus-5-5', 1_000_000, true);
    expect(settings.panelSettingsSetup('panel-1')).toEqual({ model: 'claude-opus-5-5' });
  });

  it('follows the default a renewal took, which it was given, whatever the default became meanwhile', async () => {
    const { settings, platform } = setup();
    await platform.settings.update('damocles.model', 'gpt-6-luna', 'user');
    await platform.settings.update('damocles.model', 'gpt-6.1-terra', 'user');
    settings.initPanelModel('panel-1', 'gpt-6-luna');
    settings.adoptSessionModel(HOST, 'panel-1', FOLDER, 'gpt-6-luna', 272_000, true);
    expect(settings.getConfiguredModelForPanel('panel-1')).toBe('gpt-6-luna');
    expect(settings.panelSettingsSetup('panel-1')).toEqual({});
    settings.adoptSessionModel(HOST, 'panel-1', FOLDER, 'claude-opus-5-5', 1_000_000, true);
    expect(settings.panelSettingsSetup('panel-1')).toEqual({ model: 'claude-opus-5-5' });
  });

  it('holds the model a factory default take fell back to, as a new chat does', async () => {
    const { settings, platform } = setup();
    await platform.settings.update('damocles.model', undefined, 'user');
    settings.initPanelModel('panel-1', '');
    settings.adoptSessionModel(HOST, 'panel-1', FOLDER, 'gpt-6-luna', 272_000, true);
    expect(settings.getConfiguredModelForPanel('panel-1')).toBe('gpt-6-luna');
  });
});
