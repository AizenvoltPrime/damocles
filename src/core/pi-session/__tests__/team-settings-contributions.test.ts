import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MODELS, ROLE_EFFORT_LEVELS } from '../../../shared/types/constants';
import { readContributedConfiguration } from '../../config/read-contributed-configuration';
import { MEMORY_JUDGE_CLASSIFIERS } from '../../../shared/memory-judge';
import { expectModelSetting } from './model-setting-contributions';

/**
 * Static-JSON ⟷ code drift guard. The six `damocles.team.*` VS Code contributions in package.json
 * carry hardcoded model patterns and effort enums that MUST track `DEFAULT_MODELS` (the catalog) and the
 * team effort levels. `none` is intentionally EXCLUDED from the team effort enums (no catalog model
 * advertises it), so the guard tracks `ROLE_EFFORT_LEVELS`.
 */
const packageJsonUrl = new URL('../../../../package.json', import.meta.url);
const pkg = JSON.parse(readFileSync(fileURLToPath(packageJsonUrl), 'utf8')) as {
  contributes: { configuration: { properties: Record<string, { enum?: string[]; enumItemLabels?: string[]; scope?: string }> } };
};
const properties = pkg.contributes.configuration.properties;

const MODEL_VALUES = DEFAULT_MODELS.map((m) => m.value);
const EFFORT_VALUES = ['', ...ROLE_EFFORT_LEVELS];

const MODEL_KEYS = [
  'damocles.team.leadModel',
  'damocles.team.implementorModel',
  'damocles.team.reviewerModel',
] as const;

const EFFORT_KEYS = [
  'damocles.team.leadEffort',
  'damocles.team.implementorEffort',
  'damocles.team.reviewerEffort',
] as const;

describe('team role settings contributions — sync guard', () => {
  for (const key of MODEL_KEYS) {
    it(`${key} accepts empty, every DEFAULT_MODELS value and a model added in Damocles, and links to Teams`, () => {
      expectModelSetting(key, MODEL_VALUES, 'teams');
    });
  }

  for (const key of EFFORT_KEYS) {
    it(`${key} enum equals ['', ...ROLE_EFFORT_LEVELS]`, () => {
      expect(properties[key]).toBeDefined();
      expect(properties[key]!.enum).toEqual(EFFORT_VALUES);
    });
  }
});

describe('background settings contributions: sync guard', () => {
  it('damocles.background.model accepts Automatic, every DEFAULT_MODELS value and a model added in Damocles, and links to Models & accounts', () => {
    expectModelSetting('damocles.background.model', MODEL_VALUES, 'accounts');
  });

  it("damocles.background.effort enum equals ['', ...ROLE_EFFORT_LEVELS]", () => {
    expect(properties['damocles.background.effort']!.enum).toEqual(EFFORT_VALUES);
  });

  // Memory spans workspaces, so a project file must not pick the model it runs on.
  it('declares both keys application scope, which the desktop store reads from user settings only', () => {
    const userOnly = readContributedConfiguration(fileURLToPath(new URL('../../../../', import.meta.url))).userOnlyKeys;
    for (const key of ['damocles.background.model', 'damocles.background.effort']) {
      expect(properties[key]!.scope).toBe('application');
      expect(userOnly).toContain(key);
    }
  });
});

describe('memory judge settings contributions: sync guard', () => {
  it('damocles.memory.judge accepts Automatic, the classifier choices, every DEFAULT_MODELS value and a model added in Damocles', () => {
    expectModelSetting('damocles.memory.judge', [...MEMORY_JUDGE_CLASSIFIERS.map((entry) => entry.choice), ...MODEL_VALUES], 'accounts');
  });

  // One stored value must name one judge, so no classifier choice may equal a catalog model id.
  it('keeps every classifier choice distinct from every catalog model id', () => {
    const models = new Set(DEFAULT_MODELS.map((m) => m.value));
    for (const { choice } of MEMORY_JUDGE_CLASSIFIERS) expect(models.has(choice), choice).toBe(false);
  });

  it("damocles.memory.judgeEffort enum equals ['', ...ROLE_EFFORT_LEVELS]", () => {
    expect(properties['damocles.memory.judgeEffort']!.enum).toEqual(EFFORT_VALUES);
  });

  // Memory spans workspaces, so a project file must not pick its judge.
  it('declares both keys application scope, which the desktop store reads from user settings only', () => {
    const userOnly = readContributedConfiguration(fileURLToPath(new URL('../../../../', import.meta.url))).userOnlyKeys;
    for (const key of ['damocles.memory.judge', 'damocles.memory.judgeEffort']) {
      expect(properties[key]!.scope).toBe('application');
      expect(userOnly).toContain(key);
    }
  });
});
