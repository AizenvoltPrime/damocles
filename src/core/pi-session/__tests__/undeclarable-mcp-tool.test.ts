import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as piCodingAgent from '@earendil-works/pi-coding-agent';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type AgentSession, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createFauxCore, fauxAssistantMessage, getCurrentTools } from '@earendil-works/pi-ai';
import * as piMcp from '@earendil-works/pi-mcp';
import { McpToolRegistrar } from '../tools/mcp-tools';
import { NO_RESOURCE_READ } from '../mcp/content';
import { managerWithFake, specOf } from '../mcp/__tests__/fake-server-manager';
import { withSettingsPolicy } from '../settings-policy';
import type { McpClientManager } from '../mcp/mcp-client-manager';

// Assembled from parts so the file holds no literal matching a secret scanner's token pattern.
const STUB_CREDENTIAL = ['sk', 'ant', 'oat01', 'stub'].join('-');

const UNDECLARABLE = { type: 'object', properties: { $vectorSearch: { type: 'object' } } };

describe('an MCP tool whose input schema a model refuses, in a real pi session', () => {
  const made: string[] = [];
  const sessions: AgentSession[] = [];
  const managers: McpClientManager[] = [];

  const tempDir = (prefix: string): string => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    made.push(dir);
    return dir;
  };

  afterEach(async () => {
    for (const session of sessions.splice(0)) session.dispose();
    await Promise.all(managers.splice(0).map((manager) => manager.dispose()));
    for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is left out of the next request of a transcript that had loaded it, while its sibling is restored', async () => {
    const { manager } = managerWithFake({ db: [{ name: 'count', description: 'Count documents' }, { name: 'aggregate', description: 'Aggregate', inputSchema: UNDECLARABLE }] });
    managers.push(manager);
    await manager.reconcile({ db: specOf({ command: 'db-mcp' }) });
    const registrar = new McpToolRegistrar(piCodingAgent, piMcp, manager, () => async () => NO_RESOURCE_READ);

    const cwd = tempDir('dam-undeclarable-cwd-');
    const agentDir = tempDir('dam-undeclarable-agent-');
    const declared: string[][] = [];
    const faux = createFauxCore({ api: 'anthropic-messages', provider: 'anthropic', models: [{ id: 'claude-opus-5-5' }] });
    faux.setResponses([
      (context) => {
        declared.push(getCurrentTools(context.messages as never).map((tool) => tool.name));
        return fauxAssistantMessage('done');
      },
    ]);
    const extensionFactory = (pi: ExtensionAPI): void => {
      pi.registerProvider('anthropic', { baseUrl: 'https://api.anthropic.com', api: 'anthropic-messages', streamSimple: faux.streamSimple } as never);
      registrar.attach(pi);
    };
    const settingsManager = withSettingsPolicy(SettingsManager.create(cwd, agentDir, { projectTrusted: true }));
    const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, 'auth.json'), modelsPath: path.join(agentDir, 'models.json'), refreshOnCreate: false });
    await modelRuntime.setRuntimeApiKey('anthropic', STUB_CREDENTIAL);
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [extensionFactory] } as never);
    await resourceLoader.reload();

    // The loadout an earlier build recorded once ToolSearch loaded both tools.
    const sessionManager = SessionManager.inMemory(cwd);
    sessionManager.appendMessage({
      role: 'system',
      content: '',
      toolsAdded: [
        { name: 'read', description: '', parameters: { type: 'object', properties: {} } },
        { name: 'mcp__db__count', description: 'Count documents', parameters: { type: 'object', properties: {} } },
        { name: 'mcp__db__aggregate', description: 'Aggregate', parameters: UNDECLARABLE },
      ],
      timestamp: 0,
    } as never);
    // No `tools`, as a panel session is built, so pi restores the loadout from the transcript.
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      model: modelRuntime.getModel('anthropic', 'claude-opus-5-5'),
      thinkingLevel: 'off',
      modelRuntime,
      settingsManager,
      resourceLoader,
      sessionManager,
    } as never);
    sessions.push(session);

    await session.prompt('count the documents');

    expect(declared).toHaveLength(1);
    expect(declared[0]).toContain('mcp__db__count');
    expect(declared[0]).not.toContain('mcp__db__aggregate');
  });
});
