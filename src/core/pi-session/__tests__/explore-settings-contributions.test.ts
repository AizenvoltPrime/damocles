import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MODELS, ROLE_EFFORT_LEVELS } from '../../../shared/types/constants';
import { readContributedConfiguration } from '../../config/read-contributed-configuration';
import { expectModelSetting } from './model-setting-contributions';

/** Static-JSON drift guard: the `damocles.explore.*` contributions must track `DEFAULT_MODELS` and the effort levels. */
const packageJsonUrl = new URL('../../../../package.json', import.meta.url);
const pkg = JSON.parse(readFileSync(fileURLToPath(packageJsonUrl), 'utf8')) as {
  contributes: {
    commands: { command: string }[];
    configuration: { properties: Record<string, { enum?: string[]; enumItemLabels?: string[]; default?: unknown; scope?: string }> };
  };
};
const properties = pkg.contributes.configuration.properties;

describe('explore settings contributions: sync guard', () => {
  it('damocles.explore.model accepts Default, every DEFAULT_MODELS entry and a model added in Damocles, and links to Models & accounts', () => {
    expectModelSetting('damocles.explore.model', DEFAULT_MODELS.map((m) => m.value), 'accounts');
  });

  it("damocles.explore.effort enum equals ['', ...ROLE_EFFORT_LEVELS], one label per value", () => {
    const effort = properties['damocles.explore.effort']!;
    expect(effort.enum).toEqual(['', ...ROLE_EFFORT_LEVELS]);
    expect(effort.enumItemLabels).toHaveLength(effort.enum!.length);
    expect(effort.default).toBe('');
  });

  // The spawn reads them with no folder, so a project value would follow the selected project rather than the chat's, and an untrusted repo could pick a billed model.
  it('declares both keys application scope, which only user settings set', () => {
    const userOnly = readContributedConfiguration(fileURLToPath(new URL('../../../../', import.meta.url))).userOnlyKeys;
    for (const key of ['damocles.explore.model', 'damocles.explore.effort']) {
      expect(properties[key]!.scope).toBe('application');
      expect(userOnly).toContain(key);
    }
  });

  it('no longer contributes the retired provider keys or the Explore key command', () => {
    for (const key of ['damocles.explore.enabled', 'damocles.explore.provider', 'damocles.explore.modelByProvider']) expect(properties[key]).toBeUndefined();
    expect(pkg.contributes.commands.map((c) => c.command)).not.toContain('damocles.setExploreApiKey');
  });
});
