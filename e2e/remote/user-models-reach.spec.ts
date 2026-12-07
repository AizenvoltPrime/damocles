import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import type { PortsView } from '../../src/desktop/preload/ports-channels';
import { activeChat } from '../desktop/support/fixtures';
import type { HermeticHome } from '../desktop/support/hermetic';
import { sendPrompt } from '../desktop/support/loopback-agent';
import { chatRequests, startOpenAIStub, type OpenAIStub, type RecordedRequest, type StubReply } from '../desktop/support/openai-stub';
import { openProjectChat } from '../desktop/support/screenshots';
import { selectedProjectKey, shellPage, shellState } from '../desktop/support/shell';
import { awaitTurnEnd } from '../desktop/support/ui';
import { shutdownHostDaemon } from './support/daemon-teardown';
import { addHost, endpointOpenAsHost, expect, openRemoteFolder, remoteEnv, remoteProjectKey, SSH_TAG, test } from './support/remote';
import { chatShowing, closeRemoteDialog, exited, requestQuit } from './support/remote-runs';
import { TARGET_HOME, TARGET_USER, type SshdFixture } from './support/sshd';
import { newRemoteChat } from './support/target-agent';

// A chat reaches a model whose endpoint lives on another machine, the request always running on that machine
// (docs/custom-models.md "Reach").

const APP = '/srv/app';
// sentinel keys: each must reach its stub from the machine the endpoint lives on and never rest in a file on a host
const LOCAL_KEY = 'sk-reach-local-e2e-7a41c9';
const HOST_KEY = 'sk-reach-host-e2e-2d90be';
const HOST_PORT = 47311;
const HOST_STUB_FOLDER = '/tmp/reach-stub';
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const LOCAL_MODEL = { id: 'local-model', name: 'Model Here' };
const HOST_MODEL = { id: 'host-model', name: 'Model On Host' };
const GOOGLE_MODEL = { id: 'gemini-local', name: 'Gemini Here' };
const TUNED_GOOGLE_MODEL = { id: 'tunedModels/gemini-local', name: 'Gemini Tuned Here' };
const HOST_STUB = fs.readFileSync(path.join(import.meta.dirname, 'support', 'target-model-stub.cjs'), 'utf8');

type Location = { kind: 'thisComputer' } | { kind: 'host'; hostId: string };

interface Definition {
  readonly name: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: { id: string; name: string };
  readonly location: Location;
  readonly api?: string;
}

/** This computer's models.json and its sidecar, which names where each endpoint lives (Settings' Location field). */
function writeLocalModels(home: HermeticHome, definitions: Record<string, Definition>): void {
  fs.mkdirSync(home.agentDir, { recursive: true });
  const providers = Object.fromEntries(Object.entries(definitions).map(([id, { name, baseUrl, apiKey, model, api }]) => [id, {
    name,
    baseUrl,
    api: api ?? 'openai-completions',
    apiKey,
    models: [{ ...model, reasoning: false, input: ['text'], contextWindow: 32768, maxTokens: 4096, cost: ZERO_COST }],
  }]));
  const sidecar = Object.fromEntries(Object.entries(definitions).map(([id, { baseUrl, location }]) => [id, { location, baseUrlAtWrite: baseUrl, preset: 'other', secretHeaderNames: [], keyless: false, toolCalling: {} }]));
  fs.writeFileSync(path.join(home.agentDir, 'models.json'), JSON.stringify({ providers }, null, 2));
  fs.writeFileSync(path.join(home.agentDir, 'models.damocles.json'), JSON.stringify({ providers: sidecar, shown: {}, routes: {} }, null, 2));
}

/** A stub on the host's own loopback, run with the daemon's node once the server is installed there. */
async function startHostStub(fixture: Pick<SshdFixture, 'sh'>, mode: Record<string, unknown> = {}): Promise<string> {
  const node = (await fixture.sh(`ls -d ${TARGET_HOME}/.damocles/server/*/node/node | head -n 1`, TARGET_USER)).trim();
  await fixture.sh(`mkdir -p ${HOST_STUB_FOLDER} && cat > ${HOST_STUB_FOLDER}/stub.cjs`, TARGET_USER, HOST_STUB);
  await setHostStubMode(fixture, mode);
  await fixture.sh(`(setsid ${node} ${HOST_STUB_FOLDER}/stub.cjs ${HOST_PORT} ${HOST_STUB_FOLDER} > ${HOST_STUB_FOLDER}/out.log 2>&1 &); sleep 1`, TARGET_USER);
  return `http://127.0.0.1:${HOST_PORT}/v1`;
}

const setHostStubMode = (fixture: Pick<SshdFixture, 'sh'>, mode: Record<string, unknown>): Promise<string> =>
  fixture.sh(`cat > ${HOST_STUB_FOLDER}/mode.json`, TARGET_USER, JSON.stringify(mode));

interface HostStubEntry {
  readonly event: 'request' | 'aborted' | 'done';
  readonly at: number;
  readonly url?: string;
  readonly authorization?: string | null;
  readonly prompt?: string;
}

async function hostStubLog(fixture: Pick<SshdFixture, 'sh'>): Promise<HostStubEntry[]> {
  const text = await fixture.sh(`cat ${HOST_STUB_FOLDER}/requests.log 2>/dev/null; true`, TARGET_USER);
  return text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as HostStubEntry);
}

const stopHostStub = (fixture: Pick<SshdFixture, 'sh'>): Promise<string> => fixture.sh(`pkill -u ${TARGET_USER} -f ${HOST_STUB_FOLDER}/stub.cjs; rm -rf ${HOST_STUB_FOLDER}; true`, 'root');

const hostFilesHolding = async (fixture: Pick<SshdFixture, 'sh'>, needle: string): Promise<string[]> =>
  (await fixture.sh(`grep -rlF -- '${needle}' ${TARGET_HOME} 2>/dev/null; true`, TARGET_USER)).split('\n').filter((line) => line.trim() !== '' && !line.startsWith(HOST_STUB_FOLDER));

async function connect(app: ElectronApplication, alias: string): Promise<{ hostId: string; key: string }> {
  const hostId = await addHost(app, { alias, name: alias });
  await openRemoteFolder(app, hostId, APP);
  const key = await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
  return { hostId, key };
}

/** A chat of this computer's project: its empty chat unloads while another project is selected, so selecting it shows one again. */
async function localChat(app: ElectronApplication, projectKey: string): Promise<Page> {
  await (await shellPage(app)).evaluate((key) => window.damoclesShell!.selectProject(key), projectKey);
  await expect.poll(async () => (await shellState(app)).selected.projectKey).toBe(projectKey);
  return activeChat(app);
}

async function openPicker(tab: Page): Promise<Locator> {
  await tab.getByTestId('composer-model').click();
  const menu = tab.getByTestId('composer-model-menu');
  await expect(menu).toBeVisible();
  return menu;
}

const option = (menu: Locator, name: string): Locator => menu.getByTestId('composer-model-option').filter({ hasText: name });

/** Picks the model after checking the picker's reach line for it. */
async function pickModel(tab: Page, name: string, reach: string): Promise<void> {
  const menu = await openPicker(tab);
  const picked = option(menu, name);
  await expect(picked).not.toHaveAttribute('data-unavailable', { timeout: 30_000 });
  await expect(picked.getByTestId('composer-model-reach')).toHaveText(reach);
  await picked.click();
  await expect(menu).toBeHidden();
  await expect(tab.getByTestId('composer-model')).toContainText(name);
}

async function sendAndAwait(tab: Page, text: string): Promise<void> {
  await sendPrompt(tab, text);
  await expect(tab.getByText(`Echo: ${text}`, { exact: true })).toBeVisible({ timeout: 60_000 });
  await awaitTurnEnd(tab);
}

function lastUserText(request: RecordedRequest): string {
  const messages = (request.body as { messages?: Array<{ role: string; content: unknown }> }).messages ?? [];
  const content = messages.filter((message) => message.role === 'user').at(-1)?.content;
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? '').join('') : '';
}

const localKeys = (stub: OpenAIStub, prompt: string): string[] => [...new Set(chatRequests(stub).filter((request) => lastUserText(request).includes(prompt)).map((request) => request.authorization ?? ''))];
const hostKeys = async (fixture: Pick<SshdFixture, 'sh'>, prompt: string): Promise<string[]> =>
  [...new Set((await hostStubLog(fixture)).filter((entry) => entry.event === 'request' && entry.prompt?.includes(prompt)).map((entry) => entry.authorization ?? ''))];

const listening = async (shell: Page, hostId: string): Promise<number[]> =>
  ((await shell.evaluate((id) => window.damoclesShell!.ports.get(id), hostId)) as PortsView | null)?.rows.map((row) => row.remotePort).sort((a, b) => a - b) ?? [];

interface GoogleRequest {
  readonly url: string;
  readonly method: string;
  readonly googKey: string | undefined;
  readonly authorization: string | undefined;
  readonly prompt: string;
}

/** A fake Google AI Studio on this computer's loopback: each POST streams `Echo: <last user text>` as one SSE event. */
async function startGoogleStub(requireKey: string): Promise<{ baseUrl: string; requests: GoogleRequest[]; close: () => Promise<void> }> {
  const requests: GoogleRequest[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => (body += chunk));
    req.on('end', () => {
      const contents = (JSON.parse(body || '{}') as { contents?: Array<{ role: string; parts?: Array<{ text?: string }> }> }).contents ?? [];
      const prompt = contents.filter((content) => content.role === 'user').at(-1)?.parts?.map((part) => part.text ?? '').join('') ?? '';
      const header = (name: string): string | undefined => (typeof req.headers[name] === 'string' ? req.headers[name] : undefined);
      requests.push({ url: req.url ?? '', method: req.method ?? '', googKey: header('x-goog-api-key'), authorization: header('authorization'), prompt });
      if (header('x-goog-api-key') !== requireKey) {
        res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":{"code":401,"message":"API key not valid","status":"UNAUTHENTICATED"}}');
        return;
      }
      const event = { candidates: [{ content: { parts: [{ text: `Echo: ${prompt}` }], role: 'model' }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify(event)}\n\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/v1beta`, requests, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function heldReply(chunks: [string, string]): { reply: StubReply; release: () => void; sent: Promise<void> } {
  let release!: () => void;
  let sent!: () => void;
  const sentOnce = new Promise<void>((resolve) => (sent = resolve));
  return { reply: { chunks, holds: [{ before: 1, until: new Promise<void>((resolve) => (release = resolve)), sent }] }, release, sent: sentOnce };
}

test('a local chat reaches a model on the host, a chat on the host reaches one on this computer with no port listening there, and a host chat reaches its own directly, each with its reach line', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1');
  const local = await startOpenAIStub({ models: [LOCAL_MODEL], requireKey: LOCAL_KEY });
  const held = heldReply(['Reverse part one.', ' Reverse part two.']);
  try {
    const { app } = await launch({ env: remoteEnv(ssh, mirror) });
    const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
    writeLocalModels(home, {
      'here-box': { name: 'Here box', baseUrl: local.baseUrl, apiKey: LOCAL_KEY, model: LOCAL_MODEL, location: { kind: 'thisComputer' } },
      'host-box': { name: 'Host box', baseUrl: `http://127.0.0.1:${HOST_PORT}/v1`, apiKey: HOST_KEY, model: HOST_MODEL, location: { kind: 'host', hostId } },
    });

    // before the host is connected, the local picker names it offline with Connect
    const offlineTab = await openProjectChat(app, home.project);
    const localProject = await selectedProjectKey(app);
    const menu = await openPicker(offlineTab);
    await expect(option(menu, HOST_MODEL.name)).toHaveAttribute('data-unavailable', 'endpoint-host-offline', { timeout: 30_000 });
    await expect(option(menu, HOST_MODEL.name).getByTestId('composer-model-reason')).toContainText('prod-1 is not connected');
    await expect(offlineTab.getByRole('menuitem', { name: 'Connect to prod-1' })).toBeVisible();
    await offlineTab.keyboard.press('Escape');
    await openRemoteFolder(app, hostId, APP);
    const key = await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
    const hostUrl = await startHostStub(fixture, { requireKey: HOST_KEY });
    expect(hostUrl).toBe(`http://127.0.0.1:${HOST_PORT}/v1`);

    // local chat, model on the host: endpoint.viaHost, then endpoint.execute on the host, with this computer's key
    const localTab = await localChat(app, localProject);
    await pickModel(localTab, HOST_MODEL.name, 'Runs on prod-1. This chat reaches it through prod-1.');
    await sendAndAwait(localTab, 'Local chat to the host model');
    expect(await hostKeys(fixture, 'Local chat to the host model')).toEqual([`Bearer ${HOST_KEY}`]);

    // chat on the host, model on this computer: user.endpoint to this device, served here; the host never listens for it
    const shell = await shellPage(app);
    const remoteTab = await newRemoteChat(app, key);
    await pickModel(remoteTab, LOCAL_MODEL.name, 'Runs on this computer. This chat reaches it through this computer.');
    const before = await listening(shell, hostId);
    expect(before).toContain(HOST_PORT);
    local.replies.push(held.reply);
    await sendPrompt(remoteTab, 'Host chat to the local model');
    await held.sent;
    await expect(remoteTab.getByText('Reverse part one.', { exact: false })).toBeVisible({ timeout: 60_000 });
    // a few of the daemon's port scans while the request is open find nothing new listening on the host
    for (let scan = 0; scan < 5; scan++) {
      expect(await listening(shell, hostId)).toEqual(before);
      await remoteTab.waitForTimeout(1000);
    }
    held.release();
    await expect(remoteTab.getByText('Reverse part one. Reverse part two.', { exact: false })).toBeVisible({ timeout: 60_000 });
    await awaitTurnEnd(remoteTab);
    expect(localKeys(local, 'Host chat to the local model')).toEqual([`Bearer ${LOCAL_KEY}`]);

    // chat on the host, model on the host's loopback: direct, with no hop through this computer
    await pickModel(remoteTab, HOST_MODEL.name, 'Runs on prod-1. This chat reaches it directly.');
    await sendAndAwait(remoteTab, 'Host chat to the host model');
    expect(await hostKeys(fixture, 'Host chat to the host model')).toEqual([`Bearer ${HOST_KEY}`]);

    // the host holds neither key in any file; a relayed route only ever got this computer's token
    for (const needle of [LOCAL_KEY, HOST_KEY]) expect(await hostFilesHolding(fixture, needle)).toEqual([]);
    // the stub is the test's own process on the host account, which the teardown requires empty
    await stopHostStub(fixture);
    await shutdownHostDaemon(app, hostId, fixture);
  } finally {
    held.release();
    await stopHostStub(fixture);
    await local.close();
  }
});

test('a chat on one host reaches a model on another through this computer, and a host is refused a definition not relayed to it or a path outside its base', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const x = await sshd('prod-1');
  const y = await sshd('prod-2');
  try {
    const { app } = await launch({ env: remoteEnv(ssh, mirror) });
    const onX = await connect(app, 'prod-1');
    const onY = await connect(app, 'prod-2');
    await startHostStub(x, { requireKey: HOST_KEY });
    writeLocalModels(home, {
      'host-box': { name: 'Host box', baseUrl: `http://127.0.0.1:${HOST_PORT}/v1`, apiKey: HOST_KEY, model: HOST_MODEL, location: { kind: 'host', hostId: onX.hostId } },
    });

    // chat on Y, model on X: user.endpoint to this device, endpoint.serve here, endpoint.viaHost, then endpoint.execute on X
    const tabY = await newRemoteChat(app, onY.key);
    await pickModel(tabY, HOST_MODEL.name, 'Runs on prod-1. This chat reaches it through this computer.');
    await sendAndAwait(tabY, 'Chat on Y to the model on X');
    expect(await hostKeys(x, 'Chat on Y to the model on X')).toEqual([`Bearer ${HOST_KEY}`]);
    expect(await hostFilesHolding(y, HOST_KEY)).toEqual([]);

    // what Y's engine could ask: X's own definition is relayed to X with route direct, and a path outside the base is refused
    expect(await endpointOpenAsHost(app, onX.hostId, 'host-box', '/chat/completions')).toBe('not-relayed');
    expect(await endpointOpenAsHost(app, onY.hostId, 'unknown-box', '/chat/completions')).toBe('not-relayed');
    expect(await endpointOpenAsHost(app, onY.hostId, 'host-box', '/../admin')).toBe('outside-base');
    expect(await endpointOpenAsHost(app, onY.hostId, 'host-box', '/%2e%2e/admin')).toBe('outside-base');
    expect(await endpointOpenAsHost(app, onY.hostId, 'host-box', '@evil.example/v1')).toBe('outside-base');
    expect((await hostStubLog(x)).filter((entry) => entry.url?.includes('admin'))).toEqual([]);

    await stopHostStub(x);
    await shutdownHostDaemon(app, onY.hostId, y);
    await shutdownHostDaemon(app, onX.hostId, x);
  } finally {
    await stopHostStub(x);
  }
});

test('a model on the host that waits two minutes before its first byte still answers, and Stop cancels the upstream request within one read', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1');
  try {
    const { app } = await launch({ env: remoteEnv(ssh, mirror) });
    await openProjectChat(app, home.project);
    const localProject = await selectedProjectKey(app);
    const { hostId } = await connect(app, 'prod-1');
    await startHostStub(fixture, { requireKey: HOST_KEY, firstByteDelayMs: 125_000 });
    writeLocalModels(home, { 'host-box': { name: 'Host box', baseUrl: `http://127.0.0.1:${HOST_PORT}/v1`, apiKey: HOST_KEY, model: HOST_MODEL, location: { kind: 'host', hostId } } });
    const tab = await localChat(app, localProject);
    await pickModel(tab, HOST_MODEL.name, 'Runs on prod-1. This chat reaches it through prod-1.');

    // past the 60 s handle expiry: a pending read counts as a call, so the request lives until the first byte
    await sendPrompt(tab, 'Slow first byte');
    await expect(tab.getByText('Echo: Slow first byte', { exact: true })).toBeVisible({ timeout: 240_000 });
    await awaitTurnEnd(tab);
    expect((await hostStubLog(fixture)).filter((entry) => entry.prompt === 'Slow first byte' && entry.event === 'aborted')).toEqual([]);

    // Stop mid-stream: the caller's abort cancels the pending read and closes, and the host's engine aborts the upstream
    await setHostStubMode(fixture, { requireKey: HOST_KEY, slowParts: 120, intervalMs: 1000 });
    await sendPrompt(tab, 'Stop me');
    await expect(tab.getByText('Part 2.', { exact: false })).toBeVisible({ timeout: 60_000 });
    const send = tab.getByTestId('composer-send');
    await expect(send).toHaveAttribute('aria-label', /Stop/);
    const stoppedAt = Date.now();
    await send.click();
    await expect.poll(async () => (await hostStubLog(fixture)).find((entry) => entry.event === 'aborted' && entry.prompt === 'Stop me'), { timeout: 15_000 }).toBeDefined();
    const aborted = (await hostStubLog(fixture)).find((entry) => entry.event === 'aborted' && entry.prompt === 'Stop me')!;
    // one read is at most one poll; the stub's clock and this computer's are the container's and the host's, so only a bound
    expect(aborted.at - stoppedAt).toBeLessThan(20_000);
    await stopHostStub(fixture);
    await shutdownHostDaemon(app, hostId, fixture);
  } finally {
    await stopHostStub(fixture);
  }
});

test('a chat on the host streams a reply from this computer\'s Google AI Studio model with this computer\'s key, and the host may ask nothing but that model\'s stream', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1');
  const google = await startGoogleStub(LOCAL_KEY);
  try {
    writeLocalModels(home, {
      'gemini-here': { name: 'Gemini here', baseUrl: google.baseUrl, apiKey: LOCAL_KEY, model: GOOGLE_MODEL, location: { kind: 'thisComputer' }, api: 'google-generative-ai' },
    });
    const { app } = await launch({ env: remoteEnv(ssh, mirror) });
    const { hostId, key } = await connect(app, 'prod-1');
    const tab = await newRemoteChat(app, key);
    await pickModel(tab, GOOGLE_MODEL.name, 'Runs on this computer. This chat reaches it through this computer.');
    await sendAndAwait(tab, 'Host chat to the Google model');

    // every request is the model's one stream, with this computer's key in x-goog-api-key and no other credential
    const asked = google.requests.filter((request) => request.prompt.includes('Host chat to the Google model'));
    expect(asked.length).toBeGreaterThan(0);
    for (const request of google.requests) {
      expect(request).toMatchObject({ method: 'POST', url: `/v1beta/models/${GOOGLE_MODEL.id}:streamGenerateContent?alt=sse`, googKey: LOCAL_KEY, authorization: undefined });
    }

    // what the host's engine could ask with this computer's key: nothing but that model's stream
    const count = google.requests.length;
    for (const suffix of [
      '/models/gemini-other:streamGenerateContent?alt=sse',
      `/models/${GOOGLE_MODEL.id}:generateContent`,
      `/models/${GOOGLE_MODEL.id}:countTokens`,
      `/models/${GOOGLE_MODEL.id}:streamGenerateContent?alt=sse&x=1`,
      `/models/${GOOGLE_MODEL.id}:streamGenerateContent?alt=sse&key=k`,
      `/models/${GOOGLE_MODEL.id}%2F..%2Fx:streamGenerateContent?alt=sse`,
      `/models/gemini%2Elocal:streamGenerateContent?alt=sse`,
      `/models/${GOOGLE_MODEL.id}%25:streamGenerateContent?alt=sse`,
      '/models',
    ]) {
      expect(await endpointOpenAsHost(app, hostId, 'gemini-here', suffix), suffix).toBe('outside-base');
    }
    expect(google.requests).toHaveLength(count);
    expect(await hostFilesHolding(fixture, LOCAL_KEY)).toEqual([]);
    await shutdownHostDaemon(app, hostId, fixture);
  } finally {
    await google.close();
  }
});

test('with this computer gone under Keep running, a host chat on its model ends with the device-offline reason, and a Google model whose id the route cannot confine shows route-unroutable-model-id', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1');
  const local = await startOpenAIStub({ models: [LOCAL_MODEL], requireKey: LOCAL_KEY });
  const held = heldReply(['Offline part one.', ' Offline part two.']);
  try {
    writeLocalModels(home, {
      'here-box': { name: 'Here box', baseUrl: local.baseUrl, apiKey: LOCAL_KEY, model: LOCAL_MODEL, location: { kind: 'thisComputer' } },
      'gemini-tuned': { name: 'Gemini tuned', baseUrl: 'http://127.0.0.1:9/v1beta', apiKey: LOCAL_KEY, model: TUNED_GOOGLE_MODEL, location: { kind: 'thisComputer' }, api: 'google-generative-ai' },
    });
    const env = { env: remoteEnv(ssh, mirror) };
    const first = await launch(env);
    const { hostId, key } = await connect(first.app, 'prod-1');
    const tab = await newRemoteChat(first.app, key);

    // the SDK sends a `tunedModels/…` id as a resource name of its own, outside the `/models/<id>` path a route confines
    const menu = await openPicker(tab);
    const google = option(menu, TUNED_GOOGLE_MODEL.name);
    await expect(google).toHaveAttribute('data-unavailable', 'route-unroutable-model-id', { timeout: 30_000 });
    await expect(google.getByTestId('composer-model-reason')).toContainText(`Model id ${TUNED_GOOGLE_MODEL.id} can't be reached through another machine`);
    await tab.keyboard.press('Escape');
    await expect(menu).toBeHidden();

    await pickModel(tab, LOCAL_MODEL.name, 'Runs on this computer. This chat reaches it through this computer.');
    local.replies.push(held.reply);
    await sendPrompt(tab, 'Keep going without this computer');
    await held.sent;
    await expect(tab.getByText('Offline part one.', { exact: false })).toBeVisible({ timeout: 60_000 });
    await requestQuit(first.app);
    const { dialog } = await closeRemoteDialog(first.app);
    await dialog.getByRole('button', { name: 'Keep running' }).click();
    await exited(first);

    // the next launch shows the turn ended with the reason, never a request that went direct from the host
    const second = await launch(env);
    await remoteProjectKey(second.app, { authorityKey: `ssh+${hostId}` }, APP);
    await chatShowing(second.app, 'which is offline');
    expect(chatRequests(local).filter((request) => lastUserText(request).includes('Keep going without this computer'))).toHaveLength(1);
    expect(await hostFilesHolding(fixture, LOCAL_KEY)).toEqual([]);
    await shutdownHostDaemon(second.app, hostId, fixture);
  } finally {
    held.release();
    await local.close();
  }
});
