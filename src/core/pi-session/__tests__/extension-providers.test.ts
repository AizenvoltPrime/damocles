import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { englishText } from '../../../shared/localized-text';
import { PiRuntime } from '../pi-runtime';
import type { FolderRuntime } from '../folder-runtime';
import { initPiLoader } from '../pi-loader';
import { extensionProviderRows } from '../user-models';
import { installFakePlatform } from '../../../__mocks__/fake-platform';

const PACKAGE = 'pi-test-router';

// A pi package that registers a provider with one model, and a virtual model that routes to it.
const EXTENSION = `
export default function (pi) {
  pi.registerProvider('test-router', {
    name: 'Test Router',
    baseUrl: 'http://127.0.0.1:9/v1',
    api: 'openai-completions',
    apiKey: 'none',
    models: [{ id: 'small', name: 'Small', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }],
  });
  pi.registerVirtualModel({
    provider: 'test-router',
    id: 'auto',
    name: 'Auto',
    route: (request, ctx) => ({ model: ctx.modelRegistry.find('test-router', 'small'), thinkingLevel: 'off' }),
  });
}
`;

type HotReload = { _hotReloadExtensions(folders: readonly FolderRuntime[]): Promise<unknown> };

describe('models an installed pi package registers', () => {
  const made: string[] = [];

  const tempDir = (prefix: string): string => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    made.push(dir);
    return dir;
  };

  beforeAll(async () => {
    if (!(await initPiLoader())) throw new Error('pi failed to load');
  }, 60_000);

  afterEach(async () => {
    await PiRuntime.disposeInstance();
    for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('appear after a hot reload of the extensions as a read-only provider and in the model list', async () => {
    installFakePlatform();
    const agentDir = tempDir('damocles-ext-agent-');
    const workspace = tempDir('damocles-ext-ws-');
    const runtime = PiRuntime.get(agentDir);
    await runtime.init();
    const folder = await runtime.folder(workspace);
    expect(runtime.userModelInfos().some((info) => info.origin?.provider === 'test-router')).toBe(false);

    const pkg = path.join(tempDir('damocles-ext-pkg-'), PACKAGE);
    fs.mkdirSync(pkg);
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: PACKAGE, type: 'module', pi: { extensions: ['./index.js'] } }));
    fs.writeFileSync(path.join(pkg, 'index.js'), EXTENSION);
    fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ packages: [pkg] }));
    let changes = 0;
    const stop = PiRuntime.onUserModelsChange(() => changes++);
    try {
      await (runtime as unknown as HotReload)._hotReloadExtensions([folder]);
    } finally {
      stop();
    }

    expect(changes).toBeGreaterThan(0);
    const infos = runtime.userModelInfos().filter((info) => info.origin?.provider === 'test-router');
    expect(infos.map((info) => [info.value, info.origin])).toEqual([
      ['test-router/small', { kind: 'extension', provider: 'test-router', providerName: 'Test Router', packageName: PACKAGE }],
      ['test-router/auto', { kind: 'extension', provider: 'test-router', providerName: 'Test Router', packageName: PACKAGE, virtual: true }],
    ]);
    const rows = extensionProviderRows(runtime.modelRuntime!, runtime.extensionInputs());
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({ id: 'test-router', name: 'Test Router', packageName: PACKAGE });
    expect(row.models.map((model) => [model.value, model.virtual])).toEqual([['test-router/small', false], ['test-router/auto', true]]);
    expect([row.badge, row.badgeTooltip, row.status, row.meta].map(englishText)).toEqual([
      `From ${PACKAGE}`,
      `Registered by the pi package ${PACKAGE}. Read-only.`,
      'Read-only',
      '2 models · 1 virtual',
    ]);
  }, 60_000);

  it('replace Damocles\' StepFun while a package registers stepfun, and give it back once the package is gone', async () => {
    installFakePlatform();
    const agentDir = tempDir('damocles-ext-agent-');
    const runtime = PiRuntime.get(agentDir);
    await runtime.init();
    const folder = await runtime.folder(tempDir('damocles-ext-ws-'));
    const stepfunIds = () => runtime.modelRuntime!.getModels('stepfun').map((model) => model.id);
    expect(stepfunIds()).toEqual(['step-5-preview']);

    const pkg = path.join(tempDir('damocles-ext-pkg-'), 'pi-stepfun');
    fs.mkdirSync(pkg);
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'pi-stepfun', type: 'module', pi: { extensions: ['./index.js'] } }));
    fs.writeFileSync(path.join(pkg, 'index.js'), `export default function (pi) {
  pi.registerProvider('stepfun', { baseUrl: 'http://127.0.0.1:9/v1', api: 'openai-completions', apiKey: 'none', models: [{ id: 'small', name: 'Small', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }] });
}
`);
    fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ packages: [pkg] }));
    await (runtime as unknown as HotReload)._hotReloadExtensions([folder]);
    expect(stepfunIds()).toEqual(['small']);

    fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ packages: [] }));
    await (runtime as unknown as HotReload)._hotReloadExtensions([folder]);
    expect(stepfunIds()).toEqual(['step-5-preview']);
  }, 60_000);
});
