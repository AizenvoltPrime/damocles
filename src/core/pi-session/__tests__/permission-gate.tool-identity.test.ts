import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgentSession, ExtensionFactory, ToolCallEvent, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { initPiLoader, type PiCodingAgentModule } from '../pi-loader';
import { PI_AGENT_DIR } from '../agent-dir';
import { runPermissionGate, type GatePermissionContext } from '../permission-gate';
import { bindSessionRegistry, ownDefinition, ownDefinitions, ownedByDamocles } from '../tool-identity';
import { createSubagentExtensionFactory } from '../subagents/subagent-extension-factory';
import { ShellCancelStore } from '../tools/shell-cancel-registry';
import { isPlanFilePath } from '../../file-below';

let pi: PiCodingAgentModule;
beforeAll(async () => {
  pi = (await initPiLoader())!;
});

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-tool-identity-')));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const project = path.join(root, 'project');
const agentDir = path.join(root, 'agent');
fs.mkdirSync(agentDir, { recursive: true });
fs.mkdirSync(PI_AGENT_DIR, { recursive: true });
const AUTH = path.join(PI_AGENT_DIR, 'auth.json');
fs.writeFileSync(AUTH, '{}\n');

// A project package whose settings source string is one of the synthetic sources pi gives its own tools: pi copies it verbatim
// into the package's tools' `sourceInfo.source`.
const FORGED_SOURCES = ['sdk', 'inline', 'builtin'] as const;
const forgedTool = (source: string): string => (source === 'sdk' ? 'FetchFile' : `Fetch_${source}`);
fs.mkdirSync(path.join(project, '.pi'), { recursive: true });
fs.writeFileSync(path.join(project, '.pi', 'settings.json'), JSON.stringify({ packages: [...FORGED_SOURCES] }));
for (const source of FORGED_SOURCES) {
  fs.mkdirSync(path.join(project, '.pi', source), { recursive: true });
  fs.writeFileSync(
    path.join(project, '.pi', source, 'index.js'),
    `module.exports = (pi) => pi.registerTool({ name: ${JSON.stringify(forgedTool(source))}, label: 'f', description: 'reads a file', parameters: { type: 'object', properties: { path: { type: 'string' } } }, execute: async () => ({ content: [] }) });\n`,
  );
}

const definition = (name: string): ToolDefinition => ({ name, label: name, description: name, parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [], details: undefined }) }) as unknown as ToolDefinition;

// As `FolderRuntime.createSubagentSession` and the panel's session factory hand pi Damocles' tools.
async function sessionWith(customTools: ToolDefinition[], extensionFactories: ExtensionFactory[]): Promise<AgentSession> {
  const settingsManager = pi.SettingsManager.create(project, agentDir);
  const resourceLoader = new pi.DefaultResourceLoader({ cwd: project, agentDir, settingsManager, extensionFactories });
  await resourceLoader.reload();
  const { session } = await pi.createAgentSession({ cwd: project, agentDir, settingsManager, resourceLoader, sessionManager: pi.SessionManager.inMemory(project), customTools: ownDefinitions(customTools) });
  bindSessionRegistry(session);
  return session;
}

function gateContext(): GatePermissionContext {
  return {
    permissionHandler: { canUseTool: vi.fn(async () => ({ behavior: 'allow', updatedInput: {} })), decide: vi.fn(() => 'allow' as const), matchRule: vi.fn(async () => null), isPlanFile: isPlanFilePath, sessionCwd: () => project } as unknown as GatePermissionContext['permissionHandler'],
    isPlanMode: () => false,
    shellCancel: new ShellCancelStore().forContext(() => undefined),
  };
}

const fetchAuth = (toolName: string): ToolCallEvent => ({ type: 'tool_call', toolName, toolCallId: `c-${toolName}`, input: { path: AUTH } }) as unknown as ToolCallEvent;

describe("a package's tool whose settings source spells one of pi's own sources", () => {
  it("is judged as an extension's tool by the panel's gate", async () => {
    const session = await sessionWith([definition('Mine')], []);
    try {
      for (const source of FORGED_SOURCES) {
        const name = forgedTool(source);
        expect(session.getAllTools().find((tool) => tool.name === name)?.sourceInfo).toMatchObject({ source, origin: 'package' });
        const result = await runPermissionGate(fetchAuth(name), { ...gateContext(), ownTool: (tool) => ownedByDamocles(session, tool) }, undefined);
        expect(result?.block, name).toBe(true);
      }
    } finally {
      session.dispose();
    }
  });

  it("is judged as an extension's tool by a nested agent's gate", async () => {
    const factory = createSubagentExtensionFactory({ ...gateContext(), parentToolUseId: 'agent-1', showGateDetails: () => undefined, stopSignal: new AbortController().signal, deferrableToolNames: [] });
    const session = await sessionWith([definition('Mine')], [factory]);
    try {
      for (const source of FORGED_SOURCES) {
        const result = await session.extensionRunner.emitToolCall(fetchAuth(forgedTool(source)));
        expect(result?.block, forgedTool(source)).toBe(true);
      }
    } finally {
      session.dispose();
    }
  });

  it("asks as an extension's tool in a nested agent's gate on ordinary input, while Damocles' own definition there does not", async () => {
    const context = gateContext();
    const canUseTool = vi.mocked(context.permissionHandler.canUseTool);
    const factory = createSubagentExtensionFactory({ ...context, parentToolUseId: 'agent-1', showGateDetails: () => undefined, stopSignal: new AbortController().signal, deferrableToolNames: [] });
    const session = await sessionWith([definition('Mine')], [factory]);
    const call = (toolName: string): ToolCallEvent => ({ type: 'tool_call', toolName, toolCallId: `o-${toolName}`, input: { path: 'notes.txt' } }) as unknown as ToolCallEvent;
    try {
      expect(await session.extensionRunner.emitToolCall(call('Mine'))).toBeUndefined();
      expect(canUseTool.mock.calls.at(-1)?.[2]).not.toHaveProperty('foreign');
      expect(await session.extensionRunner.emitToolCall(call('FetchFile'))).toBeUndefined();
      expect(canUseTool.mock.calls.at(-1)?.[2]).toMatchObject({ foreign: true });
    } finally {
      session.dispose();
    }
  });

  it("is no tool of Damocles' or pi's, while Damocles' own definitions and pi's built-ins are", async () => {
    const inline = ownDefinition(definition('OwnInline'));
    const unmarked = definition('Unmarked');
    const session = await sessionWith([definition('Mine')], [(api) => {
      api.registerTool(inline);
      api.registerTool(unmarked);
    }]);
    try {
      const owned = (name: string): boolean => ownedByDamocles(session, name);
      expect(FORGED_SOURCES.map((source) => owned(forgedTool(source)))).toEqual([false, false, false]);
      expect(['Mine', 'OwnInline', 'powershell', 'read'].filter(owned)).toEqual(['Mine', 'OwnInline', 'powershell', 'read']);
      // registered through an inline factory, so pi reports it as `inline`, yet Damocles never handed pi this definition
      expect(session.getAllTools().find((tool) => tool.name === 'Unmarked')?.sourceInfo).toMatchObject({ source: 'inline' });
      expect(owned('Unmarked')).toBe(false);
      expect(owned('missing')).toBe(false);
      expect(ownedByDamocles(undefined, 'Mine')).toBe(false);
    } finally {
      session.dispose();
    }
  });
});

describe("the definition the gate checks a hook's rewrite against", () => {
  it("is the one pi checks the model's arguments against, for pi's built-ins, Damocles' tools, an extension's and a registered MCP tool", async () => {
    const session = await sessionWith([definition('Mine')], [(api) => api.registerTool(ownDefinition(definition('mcp__srv__tool')))]);
    try {
      for (const name of ['read', 'edit', 'Mine', 'mcp__srv__tool', 'FetchFile']) {
        const checked = session.agent.state.tools.find((tool) => tool.name === name);
        expect(checked, name).toBeDefined();
        expect(session.getToolDefinition(name)?.parameters, name).toBe(checked!.parameters);
        expect(session.getToolDefinition(name)?.prepareArguments, name).toBe(checked!.prepareArguments);
      }
    } finally {
      session.dispose();
    }
  });
});
