import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { activeChat } from '../desktop/support/fixtures';
import { writeUserSettings, type HermeticHome } from '../desktop/support/hermetic';
import { sendPrompt } from '../desktop/support/loopback-agent';
import { agentRequests, startOpenAIStub, STUB_MODEL_ID, type OpenAIStub, type RecordedRequest, type StubReply } from '../desktop/support/openai-stub';
import { closeSettingsModal, openSettingsModal } from '../desktop/support/settings';
import { awaitTurnEnd, hostMessages, recordHostMessages } from '../desktop/support/ui';
import { QWEN } from '../desktop/support/user-models';
import { customProviderDef } from '../../src/core/pi-session/provider-defs';
import { CLIENT_MODEL_STEPFUN_FEATURE } from '../../src/shared/remote-user';
import { shutdownHostDaemon } from './support/daemon-teardown';
import { CURRENT_PACKAGE, daemonFeatures, installOlderServer, OLD } from './support/older-server';
import { addHost, expect, openRemoteFolder, remoteEnv, remoteProjectKey, SSH_TAG, test } from './support/remote';
import { closeRemoteDialog, exited, requestQuit, targetCoreLog, targetSessions } from './support/remote-runs';
import { secondDevice } from './support/second-device';
import { containerReachableAddress, HOST_FROM_CONTAINER, TARGET_HOME, TARGET_USER, type SshdFixture } from './support/sshd';
import { newRemoteChat, startTargetStub } from './support/target-agent';

// A chat on a host runs a model this computer defines, and Settings edits the host's own list (docs/custom-models.md "Your
// models in a chat on a host").

const APP = '/srv/app';
const HOST_AGENT_DIR = `${TARGET_HOME}/.damocles/pi/agent`;
// sentinel keys: each must reach the stub and never rest in a file on the host
const RELAY_KEY = 'sk-relay-e2e-5c1f02';
const SECOND_KEY = 'sk-relay-second-e2e-91ad7e';
const HOST_LIST_KEY = 'sk-host-list-e2e-3b8e44';
const RELAY_MODEL = { id: 'relay-model', name: 'Relay Model' };
const LAB_MODEL = { id: 'lab-model', name: 'Lab Model' };
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** A hand-written provider of this computer's models.json: direct, its literal key resolved here and sent through the broker. */
function provider(name: string, baseUrl: string, apiKey: string, model: { id: string; name: string }): Record<string, unknown> {
  return { name, baseUrl, api: 'openai-completions', apiKey, models: [{ ...model, reasoning: false, input: ['text'], contextWindow: 32768, maxTokens: 4096, cost: ZERO_COST }] };
}

function writeLocalModels(home: HermeticHome, providers: Record<string, unknown>): void {
  fs.mkdirSync(home.agentDir, { recursive: true });
  fs.writeFileSync(path.join(home.agentDir, 'models.json'), JSON.stringify({ providers }, null, 2));
}

async function writeHostModels(fixture: Pick<SshdFixture, 'sh'>, providers: Record<string, unknown>): Promise<void> {
  await fixture.sh(`umask 077 && mkdir -p ${HOST_AGENT_DIR} && cat > ${HOST_AGENT_DIR}/models.json`, TARGET_USER, JSON.stringify({ providers }, null, 2));
}

const hostModels = (fixture: Pick<SshdFixture, 'sh'>): Promise<string> => fixture.sh(`cat ${HOST_AGENT_DIR}/models.json 2>/dev/null; true`, TARGET_USER);

/** Every file under the target account's home that holds `needle`. */
const hostFilesHolding = async (fixture: Pick<SshdFixture, 'sh'>, needle: string): Promise<string[]> =>
  (await fixture.sh(`grep -rlF -- '${needle}' ${TARGET_HOME} 2>/dev/null; true`, TARGET_USER)).split('\n').filter((line) => line.trim() !== '');

/** A stub the container reaches at a non-loopback address, so a definition naming it routes direct from the host. */
const hostReachableStub = async (models: Array<{ id: string }>, requireKey?: string): Promise<OpenAIStub> =>
  startOpenAIStub({ listenAddress: await containerReachableAddress(), hostName: HOST_FROM_CONTAINER, models, ...(requireKey !== undefined ? { requireKey } : {}) });

async function connect(app: ElectronApplication): Promise<{ hostId: string; key: string }> {
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  const key = await openRemoteFolder(app, hostId, APP);
  await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
  return { hostId, key };
}

async function openPicker(tab: Page): Promise<Locator> {
  await tab.getByTestId('composer-model').click();
  const menu = tab.getByTestId('composer-model-menu');
  await expect(menu).toBeVisible();
  return menu;
}

const option = (menu: Locator, name: string): Locator => menu.getByTestId('composer-model-option').filter({ hasText: name });

async function pickModel(tab: Page, name: string): Promise<void> {
  const menu = await openPicker(tab);
  const picked = option(menu, name);
  await expect(picked).not.toHaveAttribute('data-unavailable');
  await picked.click();
  await expect(menu).toBeHidden();
  await expect(tab.getByTestId('composer-model')).toContainText(name);
}

async function sendAndAwait(tab: Page, text: string): Promise<void> {
  await sendPrompt(tab, text);
  await expect(tab.getByText(`Echo: ${text}`, { exact: true })).toBeVisible({ timeout: 60_000 });
  await awaitTurnEnd(tab);
}

/** The text of a request's last user message: which prompt the model request belongs to. */
function lastUserText(request: RecordedRequest): string {
  const messages = (request.body as { messages?: Array<{ role: string; content: unknown }> }).messages ?? [];
  const content = messages.filter((message) => message.role === 'user').at(-1)?.content;
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? '').join('') : '';
}

/** The Authorization values and model ids of the agent requests of the turn prompted with `prompt`. */
function turnRequests(stub: OpenAIStub, prompt: string): { keys: string[]; models: string[] } {
  const requests = agentRequests(stub).filter((request) => lastUserText(request).includes(prompt));
  return {
    keys: [...new Set(requests.map((request) => request.authorization ?? ''))],
    models: [...new Set(requests.map((request) => (request.body as { model?: string }).model ?? ''))],
  };
}

/** A reply whose second chunk waits for the returned release. */
function heldReply(chunks: [string, string]): { reply: StubReply; release: () => void } {
  let release!: () => void;
  return { reply: { chunks, holds: [{ before: 1, until: new Promise<void>((resolve) => (release = resolve)) }] }, release };
}

test('a remote chat runs a definition of this computer against a stub the host reaches, the host keeps no copy of it or its key, and under Keep running the turn finishes on it before its registration goes', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1');
  const stub = await hostReachableStub([RELAY_MODEL]);
  try {
    writeLocalModels(home, { 'gpu-box': provider('GPU box', stub.baseUrl, RELAY_KEY, RELAY_MODEL) });
    await writeHostModels(fixture, { 'host-own': provider('Host own', stub.baseUrl, 'host-literal', { id: 'host-own-model', name: 'Host Own Model' }) });
    const hostFileBefore = await hostModels(fixture);
    const env = { env: remoteEnv(ssh, mirror) };
    const first = await launch(env);
    const { hostId, key } = await connect(first.app);
    const tab = await newRemoteChat(first.app, key);

    // The relayed definition runs on the host, direct to the stub, with this computer's key through the broker.
    await pickModel(tab, RELAY_MODEL.name);
    await sendAndAwait(tab, 'Run on the relayed model');
    expect(turnRequests(stub, 'Run on the relayed model')).toEqual({ keys: [`Bearer ${RELAY_KEY}`], models: [RELAY_MODEL.id] });
    await expect.poll(() => targetCoreLog(fixture), { timeout: 30_000 }).toMatch(/\[relay\] registered gpu-box for /);
    expect(await hostModels(fixture)).toBe(hostFileBefore);
    expect(await hostFilesHolding(fixture, RELAY_KEY)).toEqual([]);

    // Keep running: the window closes mid-turn, the turn finishes on the relayed model, then its registration goes.
    const held = heldReply(['Relay part one.', ' Relay part two.']);
    stub.replies.push(held.reply);
    await sendPrompt(tab, 'Keep going on the relayed model');
    await expect(tab.getByText('Relay part one.', { exact: false })).toBeVisible({ timeout: 60_000 });
    expect(await targetCoreLog(fixture)).not.toMatch(/gpu-box is no longer registered/);
    await requestQuit(first.app);
    const { dialog } = await closeRemoteDialog(first.app);
    await dialog.getByRole('button', { name: 'Keep running' }).click();
    await exited(first);
    expect(await targetCoreLog(fixture)).not.toMatch(/gpu-box is no longer registered/);
    held.release();
    await expect.poll(() => targetSessions(fixture), { timeout: 60_000 }).toContain('Relay part one. Relay part two.');
    await expect.poll(() => targetCoreLog(fixture), { timeout: 60_000 }).toMatch(/gpu-box is no longer registered/);
    expect(turnRequests(stub, 'Keep going on the relayed model')).toEqual({ keys: [`Bearer ${RELAY_KEY}`], models: [RELAY_MODEL.id] });
    expect(await hostModels(fixture)).toBe(hostFileBefore);
    expect(await hostFilesHolding(fixture, RELAY_KEY)).toEqual([]);

    const second = await launch(env);
    await remoteProjectKey(second.app, { authorityKey: `ssh+${hostId}` }, APP);
    await shutdownHostDaemon(second.app, hostId, fixture);
  } finally {
    await stub.close();
  }
});

test('a second device shares a compatible definition, each turn on its own key, and sees definition-conflict naming the field for a contradictory one', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }, testInfo) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1');
  const stub = await hostReachableStub([RELAY_MODEL, LAB_MODEL]);
  const other = await secondDevice(fixture, 'prod-1', mirror);
  let failed = true;
  try {
    const labElsewhere = `http://${HOST_FROM_CONTAINER}:9/v1`;
    writeLocalModels(home, { 'gpu-box': provider('GPU box', stub.baseUrl, RELAY_KEY, RELAY_MODEL), lab: provider('Lab', stub.baseUrl, RELAY_KEY, LAB_MODEL) });
    // the same gpu-box with another key, and a lab at another address
    writeLocalModels(other.home, { 'gpu-box': provider('GPU box', stub.baseUrl, SECOND_KEY, RELAY_MODEL), lab: provider('Lab', labElsewhere, SECOND_KEY, LAB_MODEL) });
    await writeHostModels(fixture, {});

    const first = (await launch({ env: remoteEnv(ssh, mirror) })).app;
    const { hostId, key } = await connect(first);
    const tabA = await newRemoteChat(first, key);
    await pickModel(tabA, LAB_MODEL.name);
    await sendAndAwait(tabA, 'Lab on the first device');

    const secondDesktop = await other.launch();
    const second = secondDesktop.app;
    const { key: keyB } = await connect(second);
    const tabB = await newRemoteChat(second, keyB);
    const menu = await openPicker(tabB);
    const lab = option(menu, LAB_MODEL.name);
    await expect(lab).toHaveAttribute('data-unavailable', 'definition-conflict');
    // the provider by its id, which both devices' files share (design S7, S8)
    await expect(lab).toContainText('Your other device defines lab differently (baseUrl)');
    await expect(option(menu, RELAY_MODEL.name)).not.toHaveAttribute('data-unavailable');
    await tabB.keyboard.press('Escape');
    await expect(menu).toBeHidden();

    // one registration serves both devices, and each turn carries the key of the device that sent it
    await pickModel(tabB, RELAY_MODEL.name);
    await sendAndAwait(tabB, 'Shared box from the second device');
    await pickModel(tabA, RELAY_MODEL.name);
    await sendAndAwait(tabA, 'Shared box from the first device');
    expect(turnRequests(stub, 'Shared box from the second device').keys).toEqual([`Bearer ${SECOND_KEY}`]);
    expect(turnRequests(stub, 'Shared box from the first device').keys).toEqual([`Bearer ${RELAY_KEY}`]);
    expect(turnRequests(stub, 'Lab on the first device').keys).toEqual([`Bearer ${RELAY_KEY}`]);
    expect((await targetCoreLog(fixture)).match(/\[relay\] registered gpu-box for /g)).toHaveLength(1);
    for (const needle of [RELAY_KEY, SECOND_KEY]) expect(await hostFilesHolding(fixture, needle)).toEqual([]);

    // an attached device would reconnect and start the daemon again
    await secondDesktop.close();
    await shutdownHostDaemon(first, hostId, fixture);
    failed = false;
  } finally {
    await other.dispose(testInfo, failed);
    await stub.close();
  }
});

test("an id the host's own list defines shows as the host's in the picker and in Settings, and is not registered over it", { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1');
  const stub = await hostReachableStub([RELAY_MODEL, { id: 'host-box-model' }]);
  try {
    writeLocalModels(home, { 'gpu-box': provider('GPU box', stub.baseUrl, RELAY_KEY, RELAY_MODEL) });
    await writeHostModels(fixture, { 'gpu-box': provider('Host box', stub.baseUrl, 'host-literal', { id: 'host-box-model', name: 'Host Box Model' }) });
    const { app } = await launch({ env: remoteEnv(ssh, mirror) });
    const { hostId, key } = await connect(app);
    const tab = await newRemoteChat(app, key);

    const menu = await openPicker(tab);
    const relayed = option(menu, RELAY_MODEL.name);
    await expect(relayed).toHaveAttribute('data-unavailable', 'defined-on-host');
    await expect(relayed).toContainText("prod-1's own list defines gpu-box");
    await expect(option(menu, 'Host Box Model')).not.toHaveAttribute('data-unavailable');
    await tab.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    expect(await targetCoreLog(fixture)).not.toMatch(/\[relay\] registered gpu-box/);

    // Settings: the User tab marks this computer's gpu-box as the host's, and the host tab lists the host's own gpu-box
    const overlay = await openSettingsModal(app, 'accounts');
    // a remote chat's Settings opens on its host's tab
    await overlay.getByTestId('settings-scope-user').click();
    await expect(overlay.getByTestId('settings-scope-user')).toHaveAttribute('aria-selected', 'true');
    await expect(overlay.getByTestId('user-provider-row-gpu-box')).toContainText("prod-1's own list defines gpu-box");
    await overlay.getByTestId('settings-scope-host').click();
    await expect(overlay.getByTestId('user-models-loading')).toHaveCount(0, { timeout: 30_000 });
    await expect(overlay.getByTestId('user-provider-row-gpu-box')).toContainText('Host box');
    await closeSettingsModal(overlay);

    await pickModel(tab, 'Host Box Model');
    await sendAndAwait(tab, 'Run on the host box');
    expect(turnRequests(stub, 'Run on the host box')).toEqual({ keys: ['Bearer host-literal'], models: ['host-box-model'] });
    await shutdownHostDaemon(app, hostId, fixture);
  } finally {
    await stub.close();
  }
});

test("a model added to the host's own list in Settings runs in a new chat on that host, its key stored on this computer and in no host file", { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1');
  const stub = await hostReachableStub([{ id: QWEN.id }], HOST_LIST_KEY);
  try {
    await writeHostModels(fixture, {});
    const { app } = await launch({ env: remoteEnv(ssh, mirror) });
    const { hostId, key } = await connect(app);
    await newRemoteChat(app, key);

    // the host tab's own list: Add a model, as on this computer, with the key the endpoint requires
    const overlay = await openSettingsModal(app, 'accounts');
    await overlay.getByTestId('settings-scope-host').click();
    await expect(overlay.getByTestId('settings-scope-host')).toHaveAttribute('aria-selected', 'true');
    await expect(overlay.getByTestId('user-models-loading')).toHaveCount(0, { timeout: 30_000 });
    await overlay.getByTestId('user-models-add').click();
    await overlay.getByTestId('add-model-preset-lmstudio').click();
    const form = overlay.getByTestId('endpoint-form');
    await expect(form.getByText('Saved in prod-1\'s own list. The API key is stored on this computer, never on prod-1.')).toBeVisible();
    await form.locator('[data-field="baseUrl"]').fill(stub.baseUrl);
    await form.getByTestId('endpoint-api-key').fill(HOST_LIST_KEY);
    await form.getByTestId('endpoint-test').click();
    await expect(form.getByTestId('endpoint-test-result')).toHaveAttribute('data-outcome', 'connected', { timeout: 30_000 });
    await form.getByTestId('endpoint-fetch').click();
    await form.getByTestId('endpoint-fetched').locator(`[data-model="${QWEN.id}"]`).getByRole('checkbox').click();
    const row = form.locator(`[data-testid="endpoint-model-row"][data-model="${QWEN.id}"]`);
    await row.locator('button[aria-expanded]').first().click();
    await form.locator('[data-field="models.0.name"]').fill(QWEN.name);
    await form.getByTestId('endpoint-save').click();
    await expect(overlay.getByTestId('user-provider-row-lmstudio')).toBeVisible({ timeout: 30_000 });
    await closeSettingsModal(overlay);

    // the host's models.json holds the definition and no key; no file on the host does
    const written = JSON.parse(await hostModels(fixture)) as { providers: Record<string, { baseUrl?: string; apiKey?: string }> };
    expect(written.providers['lmstudio']?.baseUrl).toBe(stub.baseUrl);
    expect(written.providers['lmstudio']?.apiKey).toBeUndefined();
    expect(await hostFilesHolding(fixture, HOST_LIST_KEY)).toEqual([]);

    // a new chat on the host runs it, the stub hearing the key the host read back from this computer
    const tab = await newRemoteChat(app, key);
    await pickModel(tab, QWEN.name);
    await sendAndAwait(tab, 'Run on the host list model');
    expect(turnRequests(stub, 'Run on the host list model')).toEqual({ keys: [`Bearer ${HOST_LIST_KEY}`], models: [QWEN.id] });

    // a persistent store names the key under the host's namespace on this computer; one in memory writes no file
    const backend = await app.evaluate(({ safeStorage }) => (process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : 'os'));
    if (backend !== 'basic_text') {
      const secretsFile = path.join(home.userData, 'secrets.json');
      await expect.poll(() => fs.existsSync(secretsFile)).toBe(true);
      expect(fs.readFileSync(secretsFile, 'utf8')).toMatch(/"remote\/[^"/]+\/damocles\.userModels\.lmstudio\/apiKey"/);
    }
    await shutdownHostDaemon(app, hostId, fixture);
  } finally {
    await stub.close();
  }
});

// a daemon without userModels.stepfun refuses a StepFun extra and ignores a StepFun route, so this computer's StepFun key would go to StepFun past the route
test('a host whose Damocles predates StepFun\'s extras and routes shows StepFun needing an update, in Settings, the picker and a refused send, and gets neither StepFun\'s extra nor its key while this computer routes StepFun', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1');
  // this tree's package as an older build whose daemon does not list the feature
  await installOlderServer(fixture, CURRENT_PACKAGE, { version: OLD, withoutFeature: CLIENT_MODEL_STEPFUN_FEATURE });
  writeLocalModels(home, { stepfun: { baseUrl: 'https://gateway.invalid/stepfun', models: [{ id: 'step-x', name: 'Step X', reasoning: true }] } });
  writeUserSettings(home, { 'damocles.model': 'step-5-preview' });
  const { app } = await launch({ env: { ...remoteEnv(ssh, mirror), DAMOCLES_E2E_APP_VERSION: OLD } });
  const local = await activeChat(app);
  await recordHostMessages(local);
  await app.evaluate((_electron, [secretKey, key]) => (globalThis as unknown as { __damoclesE2e: { secrets: { store(key: string, value: string): Promise<void> } } }).__damoclesE2e.secrets.store(secretKey, key), [customProviderDef('stepfun').key.secretKey, 'sk-e2e-stepfun-6a2d'] as const);
  await expect.poll(async () => ((await hostMessages(local, 'accountInfo')).at(-1)?.['data'] as { pickerProviders?: string[] } | undefined)?.pickerProviders, { timeout: 30_000 }).toContain('stepfun');
  const { hostId, key } = await connect(app);
  expect(await daemonFeatures(fixture, OLD)).not.toContain(CLIENT_MODEL_STEPFUN_FEATURE);
  const tab = await newRemoteChat(app, key);

  // a remote chat's Settings opens on its host's tab; this computer's built-in rows are on the User tab
  const overlay = await openSettingsModal(app, 'accounts');
  await overlay.getByTestId('settings-scope-user').click();
  await expect(overlay.getByTestId('settings-scope-user')).toHaveAttribute('aria-selected', 'true');
  const stepfun = overlay.getByTestId('host-add-subrow').filter({ hasText: 'step-x' });
  await expect(stepfun.getByTestId('host-add-reason')).toHaveText('Needs a newer Damocles on prod-1', { timeout: 30_000 });
  await expect(stepfun.getByTestId('host-add-update')).toBeVisible();
  await expect(stepfun.getByTestId('host-add-button')).toHaveCount(0);
  await closeSettingsModal(overlay);

  // the host holds no StepFun key of this computer's, so its chat refuses the send before any request, and this computer's
  // page says the host's update mends it, never that a key is missing
  await expect(tab.getByTestId('composer-model')).toContainText('Step 5 Preview');
  await recordHostMessages(tab);
  await sendPrompt(tab, 'Run on StepFun');
  await expect.poll(async () => (await hostMessages(tab, 'promptReturned')).at(-1), { timeout: 30_000 })
    .toMatchObject({ account: 'stepfun' });
  await expect(tab.locator('[data-sonner-toast]').filter({ hasText: 'Needs a newer Damocles on prod-1 to send messages with this chat\'s model.' })).toHaveCount(1);
  await expect(tab.locator('[data-sonner-toast]').filter({ hasText: 'Add an API key for StepFun' })).toHaveCount(0);
  expect(await hostFilesHolding(fixture, 'sk-e2e-stepfun-6a2d')).toEqual([]);

  // the host is sent no StepFun extra, so its picker offers no Add to prod-1 that host would refuse; StepFun's own model
  // needs the host's update, which this computer's key waits for
  const menu = await openPicker(tab);
  await expect(option(menu, 'Step 5 Preview')).toHaveAttribute('data-unavailable', 'needs-update');
  await expect(option(menu, 'Step 5 Preview').getByTestId('composer-model-reason')).toContainText('Needs a newer Damocles on prod-1');
  await expect(option(menu, 'Step X')).toHaveCount(0);
  await tab.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await shutdownHostDaemon(app, hostId, fixture);
});

test('a model this computer adds to a built-in shows "Not on <host> yet" in a remote chat, and runs there after Add to <host>', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1');
  // the host lists openai at the stub; this computer holds the openai key, which the broker supplies
  const stub = await startTargetStub(home, fixture);
  try {
    const extra = { id: 'gpt-extra', name: 'GPT Extra', reasoning: false, input: ['text'], contextWindow: 32768, maxTokens: 4096, cost: ZERO_COST };
    // the seeded openai address is this device's route to the stub, since a host's own list keeps no address under a built-in id;
    // the seeded model is a listed id, which Add to <host> refuses as an extra
    const seeded = JSON.parse(fs.readFileSync(path.join(home.agentDir, 'models.json'), 'utf8')) as { providers: { openai: { baseUrl: string; api: string } } };
    writeLocalModels(home, { openai: { baseUrl: seeded.providers.openai.baseUrl, api: seeded.providers.openai.api, models: [extra] } });
    writeUserSettings(home, { 'damocles.model': STUB_MODEL_ID });
    const { app } = await launch({ env: remoteEnv(ssh, mirror) });
    const { hostId, key } = await connect(app);
    const tab = await newRemoteChat(app, key);

    const menu = await openPicker(tab);
    const added = option(menu, 'GPT Extra');
    await expect(added).toHaveAttribute('data-unavailable', 'add-to-host');
    await expect(added).toContainText('Not on prod-1 yet');
    // the row's action is a menu item beside the option, not inside it
    await added.locator('..').getByTestId('composer-model-add-to-host').click();
    await expect(added).not.toHaveAttribute('data-unavailable', { timeout: 30_000 });
    await tab.keyboard.press('Escape');
    await expect(menu).toBeHidden();

    const written = JSON.parse(await hostModels(fixture)) as { providers: Record<string, { models?: Array<{ id: string }> }> };
    expect(written.providers['openai']?.models?.map((model) => model.id)).toContain('gpt-extra');
    expect(await hostFilesHolding(fixture, 'stub-key')).toEqual([]);

    await pickModel(tab, 'GPT Extra');
    await sendAndAwait(tab, 'Run on the added model');
    expect(turnRequests(stub, 'Run on the added model')).toEqual({ keys: ['Bearer stub-key'], models: ['gpt-extra'] });
    await shutdownHostDaemon(app, hostId, fixture);
  } finally {
    await stub.close();
  }
});
