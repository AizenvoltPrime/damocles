import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { activeChat } from '../../desktop/support/fixtures';
import { seedStubModel, type HermeticHome } from '../../desktop/support/hermetic';
import { startOpenAIStub, STUB_MODEL_ID, type OpenAIStub } from '../../desktop/support/openai-stub';
import { shellPage, shellState } from '../../desktop/support/shell';
import { expect } from './remote';
import { containerReachableAddress, HOST_FROM_CONTAINER, TARGET_USER, type SshdFixture } from './sshd';

/**
 * This computer's route of `providers` to the stub, with no credential: a host sends this computer's credential only to its
 * own route, never to the host's models.json address, which serves only the host's own credential.
 */
export function routeToStub(home: HermeticHome, stub: Pick<OpenAIStub, 'baseUrl'>, providers: readonly string[] = ['openai']): void {
  const models = { providers: Object.fromEntries(providers.map((provider) => [provider, { baseUrl: stub.baseUrl }])) };
  fs.writeFileSync(path.join(home.agentDir, 'models.json'), JSON.stringify(models, null, 2));
}

/**
 * The model stub as pi's `openai` provider: the target account's agent dir lists the provider with no key, serving the host's
 * own credential. This computer, by `client`: holds its key, routes to it and selects its model (`credential`), routes to it with
 * no credential (`route`), or has neither (`none`). It listens where the container reaches it.
 */
export async function startTargetStub(home: HermeticHome, fixture: Pick<SshdFixture, 'sh'>, user: 'dev' | 'deploy' = TARGET_USER, client: 'credential' | 'route' | 'none' = 'credential'): Promise<OpenAIStub> {
  const stub = await startOpenAIStub({ listenAddress: await containerReachableAddress(), hostName: HOST_FROM_CONTAINER });
  if (client === 'credential') seedStubModel(home, stub.baseUrl);
  if (client === 'route') routeToStub(home, stub);
  const models = {
    providers: {
      openai: {
        baseUrl: stub.baseUrl,
        api: 'openai-completions',
        models: [{ id: STUB_MODEL_ID, name: 'Stub model', reasoning: false, input: ['text'], contextWindow: 272000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  };
  const agentDir = `/home/${user}/.damocles/pi/agent`;
  // umask 077: a ~/.damocles made here before stage 1 makes it must pass its privacy check
  await fixture.sh(`umask 077 && mkdir -p ${agentDir} && cat > ${agentDir}/models.json`, user, JSON.stringify(models, null, 2));
  return stub;
}

/** The conversation the chat's page names in its sends (its last sessionStarted's), once it has heard one. */
export async function namedConversation(tab: Page): Promise<string> {
  type Host = Element & { __vue_app__?: { config: { globalProperties: { $pinia: { state: { value: { session?: { currentSessionId: string | null } } } } } } } };
  const named = (): Promise<string | null> => tab.evaluate(() => (document.getElementById('app') as Host | null)?.__vue_app__?.config.globalProperties.$pinia.state.value.session?.currentSessionId ?? null);
  await expect.poll(named, { timeout: 60_000 }).toBeTruthy();
  return (await named())!;
}

/**
 * Selects the project and asks it for a new chat as New Chat does, a reused empty one or a fresh one; resolves with its page
 * once its composer shows.
 */
export async function newRemoteChat(app: ElectronApplication, projectKey: string): Promise<Page> {
  const shell = await shellPage(app);
  await shell.evaluate((key) => window.damoclesShell!.selectProject(key), projectKey);
  await expect.poll(async () => (await shellState(app)).selected.projectKey).toBe(projectKey);
  await shell.evaluate((key) => window.damoclesShell!.newChat(key), projectKey);
  await expect.poll(async () => (await shellState(app)).selected.chatId?.startsWith('new:')).toBe(true);
  const tab = await activeChat(app);
  // the composer's textbox, found in any display language
  await expect(tab.getByTestId('composer').getByRole('textbox')).toBeVisible();
  return tab;
}
