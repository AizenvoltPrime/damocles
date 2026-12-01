import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { LlamaRouterState, UserModelProvider, UserModelsState } from '@shared/user-models';
import { useSettingsStore, type KeyProviderStatus } from '../useSettingsStore';

const STATUS: KeyProviderStatus = { configured: true, external: null, signedIn: false, preferApiKey: false };

const router = (providerId: string): LlamaRouterState => ({ providerId, status: 'ready', summary: { text: { message: 'No model loaded' }, tone: 'off' }, models: [], downloads: [] }) as unknown as LlamaRouterState;
const models = (ids: string[]): UserModelsState => ({
  providers: ids.map((id) => ({ id }) as UserModelProvider),
  chatApis: [],
  reservedIds: [],
  builtins: [],
  piProviders: [],
  extensionProviders: [],
  scope: 'thisComputer',
  locations: { hosts: [] },
});

beforeEach(() => {
  setActivePinia(createPinia());
});

// provider ids come from core, a remote core's included
describe('provider records keyed by an id core sent', () => {
  it('keep __proto__ and constructor as ordinary keys, leaving every other lookup empty', () => {
    const store = useSettingsStore();
    store.setKeyProviderStatus('__proto__', STATUS);
    store.setKeyProviderStatus('constructor', STATUS);
    store.setProviderSignInState('__proto__', { phase: 'idle' });
    expect(Object.hasOwn(store.keyProviderStatus, '__proto__')).toBe(true);
    expect(store.keyProviderStatus['__proto__']).toEqual(STATUS);
    expect(store.keyProviderStatus['constructor']).toEqual(STATUS);
    expect((store.keyProviderStatus as Record<string, unknown>)['configured']).toBeUndefined();
    expect(store.keyProviderStatus['toString']).toBeUndefined();
    expect(store.keyProviderStatus['deepseek']).toBeUndefined();
    expect(Object.hasOwn(store.providerSignInState, '__proto__')).toBe(true);
    expect((store.providerSignInState as Record<string, unknown>)['phase']).toBeUndefined();
  });
});

describe('llama.cpp router states', () => {
  it('drop the state of a router the user models no longer list', () => {
    const store = useSettingsStore();
    store.setUserModels(models(['home', 'lab']));
    store.setLlamaRouterState(router('home'));
    store.setLlamaRouterState(router('lab'));
    store.setUserModels(models(['home']));
    expect(Object.keys(store.llamaRouters)).toEqual(['home']);
  });
});
