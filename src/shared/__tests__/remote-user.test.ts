import { describe, expect, it } from 'vitest';
import { carriesTemplateVar, MAX_PLAN_MODEL_ID_CHARS, MAX_PLAN_MODEL_IDS, planModelIdsOf, VOICE_VIEW_MESSAGES, VOICE_VIEW_POSTS } from '../remote-user';

describe('carriesTemplateVar', () => {
  const kwargs = { x: { $var: 'thinking.enabled' } };

  it('finds a variable under a model\'s own compat, of a definition\'s or an entry\'s models or an entry\'s model change', () => {
    expect(carriesTemplateVar({ id: 'lab', models: [{ id: 'm', compat: { chatTemplateKwargs: kwargs } }] })).toBe(true);
    expect(carriesTemplateVar({ provider: 'openai', models: [{ id: 'x', compat: { chatTemplateArgs: kwargs } }], modelOverrides: {} })).toBe(true);
    expect(carriesTemplateVar({ provider: 'openai', models: [], modelOverrides: { 'gpt-5': { compat: { chatTemplateKwargs: kwargs } } } })).toBe(true);
  });

  it('finds none under another field, deeper, nested in a kwarg value, or outside a model', () => {
    for (const model of [
      { samplingParams: { compat: { chatTemplateKwargs: kwargs } } },
      { compat: { foo: { compat: { chatTemplateKwargs: kwargs } } } },
      { compat: { chatTemplateKwargs: { compat: { chatTemplateKwargs: kwargs } } } },
      { compat: { openRouterRouting: kwargs } },
    ]) {
      expect(carriesTemplateVar({ id: 'lab', models: [{ id: 'm', ...model }] }), JSON.stringify(model)).toBe(false);
      expect(carriesTemplateVar({ provider: 'openai', models: [], modelOverrides: { 'gpt-5': model } }), JSON.stringify(model)).toBe(false);
    }
    expect(carriesTemplateVar({ id: 'lab', compat: { chatTemplateKwargs: kwargs }, models: [] })).toBe(false);
    expect(carriesTemplateVar({ id: 'lab', models: [[{ compat: { chatTemplateKwargs: kwargs } }]] })).toBe(false);
  });
});

// One rule for every reader and sender, so a local and a remote core never gate one credential differently.
describe('planModelIdsOf', () => {
  it('takes a list of ids within the bounds whole', () => {
    const ids = Array.from({ length: MAX_PLAN_MODEL_IDS }, (_, i) => `m${i}`);
    expect(planModelIdsOf(ids)).toEqual(ids);
    expect(planModelIdsOf(['x'.repeat(MAX_PLAN_MODEL_ID_CHARS)])).toEqual(['x'.repeat(MAX_PLAN_MODEL_ID_CHARS)]);
    expect(planModelIdsOf([])).toEqual([]);
  });

  it('takes any other value as no list, never a part of one', () => {
    const tooMany = Array.from({ length: MAX_PLAN_MODEL_IDS + 1 }, (_, i) => `m${i}`);
    for (const value of [tooMany, ['x'.repeat(MAX_PLAN_MODEL_ID_CHARS + 1)], [''], ['gpt-6-luna', 7], 'gpt-6-luna', undefined, null]) {
      expect(planModelIdsOf(value)).toBeUndefined();
    }
  });
});

describe('the voice messages a remote chat\'s view exchanges with this computer\'s core', () => {
  // only what the chat page sends: voice settings, keys, downloads and installs change in the User tab, never through a foreign view
  it('VOICE_VIEW_MESSAGES is exactly the chat page\'s voice messages', () => {
    expect([...VOICE_VIEW_MESSAGES].sort()).toEqual([
      'cancelVoiceRecording',
      'requestVoiceConfig',
      'startVoiceRecording',
      'stopVoiceRecording',
      'voiceAcceptFirstRunModal',
      'voiceAcceptModelUpgrade',
      'voiceCancelFirstRunModal',
      'voiceCancelModelDownload',
      'voiceDismissModelUpgrade',
      'voiceStreamDisable',
      'voiceStreamEnable',
      'voiceStreamMute',
      'voiceWebviewMicUnavailable',
    ]);
  });

  it('VOICE_VIEW_POSTS names only voice posts', () => {
    expect([...VOICE_VIEW_POSTS].every((type) => type.startsWith('voice') || type.startsWith('transcription'))).toBe(true);
    expect(VOICE_VIEW_POSTS.size).toBe(22);
  });
});
