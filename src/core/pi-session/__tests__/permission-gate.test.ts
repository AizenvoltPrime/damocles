import { describe, it, expect, vi, beforeAll, afterAll, afterEach, onTestFinished, type Mock } from 'vitest';
// This computer as a fixed table, so no rule check here asks Windows for its names or shares.
vi.mock('../../mapped-drives', (importOriginal) => import('../../../__mocks__/mapped-drives').then((mock) => mock.withComputer(importOriginal)));
import { execFileSync } from 'child_process';
import type { ToolCallEvent } from '@earendil-works/pi-coding-agent';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { pageToolVerdict, runPermissionGate, userScopeRefusal, gateErrorFallback, formatPolicyBlockReason, callFactsOf, waitsForCheckpointBaseline, type PanelGateContext, type GatePermissionContext, type PreToolUseHookGate } from '../permission-gate';
import { ownDefinition, ownedByDamocles } from '../tool-identity';
import { clearGateDetails, recordHookInput, registerGateDetails, withGateDetails } from '../gate-details';
import { HOOK_INPUT_DETAIL_KEY } from '../../../shared/types/session';
import { knownSecrets, MASK, resetKnownSecretsForTests } from '../../forge/known-secrets';
import type { ArtifactGateScope } from '../../artifacts/artifact-write-rule';
import { agentArtifactFileOf } from '../../artifacts/artifact-paths';
import { takeApprovedWrite } from '../../artifacts/approved-writes';
import { l } from '../../l10n';
import { buildNestedMcpToolset } from '../tools/mcp-tools';
import { browserUploadPath } from '../tools/browser-tools';
import { createWriteTool } from '../tools/write-tool';
import { diffService } from '../../diff';
import { queryDosDevice } from '../../dos-devices';

// The QueryDosDeviceW answer for a drive a test maps, by name (`Q:`); a thrown Error for a failing call; any other asks Windows.
const dosDevices = vi.hoisted(() => new Map<string, string | Error>());
vi.mock('../../dos-devices', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../dos-devices')>();
  return {
    queryDosDevice: (name: string): string | undefined => {
      const answer = dosDevices.get(name);
      if (answer instanceof Error) throw answer;
      return answer ?? actual.queryDosDevice(name);
    },
    queryDosDeviceLater: async (name: string): Promise<string | undefined> => {
      const answer = dosDevices.get(name);
      if (answer instanceof Error) throw answer;
      return answer ?? actual.queryDosDeviceLater(name);
    },
  };
});
// A settings file's injected network-rule check failure, which the permission reader takes as the file being unreadable.
const checkFailures = vi.hoisted(() => new Map<string, Error>());
vi.mock('../../config/local-config-path', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/local-config-path')>();
  return {
    ...actual,
    checkConfigPath: async (baseFolder: string, file: string) => {
      const failure = checkFailures.get(file);
      if (failure !== undefined) throw failure;
      return actual.checkConfigPath(baseFolder, file);
    },
  };
});
import type { McpToolDescriptor } from '../mcp/types';
import type { McpClientManager } from '../mcp/mcp-client-manager';
import { getPiCodingAgent, initPiLoader, type PiCodingAgentModule } from '../pi-loader';
import { DAMOCLES_ARTIFACTS_DIR, DAMOCLES_DESIGNS_DIR, DAMOCLES_PLANS_DIR } from '../../paths';
import { isPlanFilePath } from '../../file-below';
import { designFolderOf } from '../../design/design-paths';
import { FEEDBACK_MARKER, POLICY_BLOCK_MARKER } from '../../../shared/types/constants';
import { PermissionHandler, type CanUseToolContext, type PermissionResult } from '../../permission-handler';
import { buildUserFileEditDenyResult, buildUnaskedDenyResult } from '../../permission-handler/utils';
import { DiffManager } from '../../permission-handler/diff-manager';
import { createFakePlatform } from '../../../__mocks__/fake-platform';
import { createFakeRemoteHost } from '../../../__mocks__/fake-remote-host';
import type { ExtensionToWebviewMessage } from '../../../shared/types/messages';
import { englishText } from '../../../shared/localized-text';
import type { ToolCallHookResult } from '../hooks/dispatch';
import { ShellCancelStore } from '../tools/shell-cancel-registry';
import { provenReadOnlyShell, type ChatMachine } from '../proven-shell';
import { gitBashInstall } from './git-bash-fixture';
import * as piMcp from '@earendil-works/pi-mcp';
import { setLocalForgeAccounts } from '../../user-scope';
import { PermissionRulesUnreadable } from '../../permission-handler/permission-settings';
import type { ForgeToolsPort } from '../tools/forge-tools';
import { authFilePath } from '../auth-file';
import { PI_AGENT_DIR } from '../agent-dir';

// An Edit's approval diff runs pi's edit.
beforeAll(async () => {
  await initPiLoader();
});

function ev(toolName: string, toolCallId: string, input: Record<string, unknown> = {}): ToolCallEvent {
  return { type: 'tool_call', toolName, toolCallId, input } as unknown as ToolCallEvent;
}

// A tool definition whose parameters take any object, so a hook's rewrite reaches the checks after it as written.
const anyObject = (name: string) => ({ name, parameters: { type: 'object' } });

// The design write rule's reason for a write tool's target in the designs folder that is no designer file (D65).
const DESIGNS_FOLDER_RULE = 'is in the designs folder';

// A machine whose PowerShell PATH is empty, so PowerShell finds no script for any command.
const GIT_BASH = gitBashInstall();
const NO_PATH_MACHINE: ChatMachine = {
  platform: process.platform,
  allowedNetworkHosts: () => Promise.resolve(new Set()),
  powerShellSearch: () => Promise.resolve({ path: '', pathext: undefined, pwshHome: undefined }),
  lookupFolders: () => Promise.resolve([]),
  shellPath: () => GIT_BASH,
};

function makePanel(opts: {
  plan?: boolean;
  readOnlyShell?: boolean;
  canUse?: () => Promise<PermissionResult>;
  decide?: () => 'allow' | 'deny' | 'ask';
  rule?: () => Promise<'allow' | 'deny' | 'ask' | null>;
  mcpReadOnly?: (name: string) => boolean;
  cwd?: string;
}) {
  const canUseTool = vi.fn<PermissionHandler['canUseTool']>(opts.canUse ?? (async (): Promise<PermissionResult> => ({ behavior: 'allow', updatedInput: {} })));
  const decide = vi.fn<PermissionHandler['decide']>(opts.decide ?? (() => 'allow' as const));
  const matchRule = vi.fn<PermissionHandler['matchRule']>(opts.rule ?? (async () => null));
  const permissionHandler = { canUseTool, decide, matchRule, isPlanFile: isPlanFilePath, sessionCwd: () => opts.cwd ?? path.resolve('/repo') } as unknown as PanelGateContext['permissionHandler'];
  const panel: PanelGateContext = {
    permissionHandler,
    isPlanMode: () => Boolean(opts.plan),
    shellCancel: new ShellCancelStore().forContext(() => undefined),
    budgetStopRequested: () => false,
    ...(opts.readOnlyShell ? { readOnlyShell: true } : {}),
    ...(opts.mcpReadOnly ? { isMcpReadOnly: opts.mcpReadOnly } : {}),
    getSessionModel: () => 'claude-opus-4-8',
    memoryWorkspace: () => '/repo',
    getSystemPromptEnv: () => ({
      cwd: '/repo',
      model: 'claude-opus-4-8',
      isGitRepo: true,
      platform: 'linux',
      shell: 'bash',
      osVersion: 'Linux test',
      compassEnabled: false,
      thinkingDisabled: false,
    }),
    getPlanFilePath: () => '/home/.damocles/plans/plan-test.md',
    postMessage: () => undefined,
    showGateDetails: () => undefined,
    machine: NO_PATH_MACHINE,
  };
  return { panel, canUseTool, decide, matchRule };
}

describe('runPermissionGate', () => {
  it('auto-allows read tools without calling canUseTool', async () => {
    const { panel, canUseTool, decide, matchRule } = makePanel({ decide: () => 'allow' });
    const result = await runPermissionGate(ev('read', 't1', { path: '/a.ts' }), panel, undefined);
    expect(result).toBeUndefined();
    expect(canUseTool).not.toHaveBeenCalled();
    // The evaluator sees the Damocles shape (file_path), not pi's raw `path`.
    expect(matchRule).toHaveBeenCalledWith('Read', { file_path: '/a.ts' }, undefined, {});
    expect(decide).toHaveBeenCalledWith('Read', { file_path: '/a.ts' }, null, false, false);
  });

  it('blocks a read tool denied by a settings rule, rendering as denied (marker present)', async () => {
    const { panel } = makePanel({ decide: () => 'deny' });
    const result = await runPermissionGate(ev('read', 't1'), panel, undefined);
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
  });

  it('routes write tools through canUseTool with the pi toolCallId as the correlation id', async () => {
    const { panel, canUseTool } = makePanel({ canUse: async () => ({ behavior: 'allow', updatedInput: {} }) });
    const result = await runPermissionGate(ev('write', 'call-42', { path: '/a.ts', content: 'x' }), panel, undefined);
    expect(result).toBeUndefined();
    expect(canUseTool).toHaveBeenCalledTimes(1);
    const [name, input, ctx] = canUseTool.mock.calls[0]!;
    expect(name).toBe('Write');
    expect(input).toEqual({ file_path: '/a.ts', content: 'x' });
    expect(ctx.toolUseID).toBe('call-42');
  });

  it('blocks a denied write and formats the reason as denied (FR-9 marker)', async () => {
    const { panel } = makePanel({ canUse: async () => ({ behavior: 'deny', message: 'User rejected the file modification' }) });
    const result = await runPermissionGate(ev('Edit', 'c1', { file_path: '/a', old_string: 'a', new_string: 'b' }), panel, undefined);
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(FEEDBACK_MARKER);
  });

  it('blocks a non-plan-file Edit in plan mode without prompting', async () => {
    const { panel, canUseTool } = makePanel({ plan: true });
    const result = await runPermissionGate(ev('Edit', 'c1', { file_path: '/repo/app.ts', old_string: 'a', new_string: 'b' }), panel, undefined);
    expect(result?.block).toBe(true);
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it('blocks a non-plan-file write in plan mode (only the plan file is exempt)', async () => {
    const { panel, canUseTool } = makePanel({ plan: true });
    const result = await runPermissionGate(ev('write', 'c1', { path: '/repo/app.ts', content: 'x' }), panel, undefined);
    expect(result?.block).toBe(true);
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it('auto-allows team_record_verification in plan mode — the one team tool that touches fs/git', async () => {
    // It shells out (read-only `git rev-parse`/`git status`) and reads files to fingerprint the tree,
    // which the "team tools touch no fs/shell" justification for GATEABLE_MODULE_NAMES no longer covers.
    // Pin the classification rather than assume it: strictly read-only, so auto-allow is correct, but a
    // future team tool that WRITES must not inherit this by analogy.
    const { panel, canUseTool } = makePanel({ plan: true });
    const result = await runPermissionGate(ev('team_record_verification', 'c1', { command: 'npx vitest run', result: 'pass' }), panel, undefined);
    expect(result).toBeUndefined();
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it('auto-allows a browser tool in plan mode without prompting (module gate precedes the plan block)', async () => {
    const { panel, canUseTool } = makePanel({ plan: true });
    const result = await runPermissionGate(ev('BrowserOpen', 'c1', { url: 'http://localhost:3000' }), panel, undefined);
    expect(result).toBeUndefined();
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it('auto-allows a provably read-only shell command in plan mode without prompting', async () => {
    const { panel, canUseTool, matchRule } = makePanel({ plan: true });
    const result = await runPermissionGate(ev('bash', 'c1', { command: 'git status' }), panel, undefined);
    expect(result).toBeUndefined();
    expect(matchRule).toHaveBeenCalledWith('Bash', { command: 'git status' }, undefined, {});
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it('prompts for a provably read-only shell command in plan mode when an ask rule names it', async () => {
    const { panel, canUseTool } = makePanel({ plan: true, rule: async () => 'ask' });
    const result = await runPermissionGate(ev('bash', 'c1', { command: 'git status' }), panel, undefined);
    expect(result).toBeUndefined();
    expect(canUseTool).toHaveBeenCalledTimes(1);
  });

  it('blocks a read-only shell command in plan mode when a settings rule denies it (marker present)', async () => {
    const { panel, canUseTool } = makePanel({ plan: true, rule: async () => 'deny' });
    const result = await runPermissionGate(ev('bash', 'c1', { command: 'git status' }), panel, undefined);
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it('routes a shell command the classifier cannot prove read-only in plan mode to the approval flow', async () => {
    const { panel, canUseTool } = makePanel({ plan: true });
    const command = 'curl -s http://127.0.0.1:9001/v1/models && systemctl list-units';
    const result = await runPermissionGate(ev('bash', 'c1', { command }), panel, undefined);
    expect(result).toBeUndefined();
    expect(canUseTool).toHaveBeenCalledTimes(1);
    expect(canUseTool.mock.calls[0]?.[0]).toBe('Bash');
  });

  it('attributes a rejected plan-mode shell prompt to the user', async () => {
    const { panel } = makePanel({ plan: true, canUse: async () => ({ behavior: 'deny', message: 'User rejected the command' }) });
    const result = await runPermissionGate(ev('bash', 'c1', { command: 'systemctl list-units' }), panel, undefined);
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(FEEDBACK_MARKER);
  });

  it('auto-allows a provably read-only PowerShell command in plan mode without prompting', async () => {
    const { panel, canUseTool, matchRule } = makePanel({ plan: true });
    const result = await runPermissionGate(ev('PowerShell', 'c1', { command: 'Get-Content a.txt' }), panel, undefined);
    expect(result).toBeUndefined();
    expect(matchRule).toHaveBeenCalledWith('PowerShell', { command: 'Get-Content a.txt' }, undefined, {});
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it('routes a PowerShell command the classifier cannot prove read-only in plan mode to the approval flow', async () => {
    const { panel, canUseTool } = makePanel({ plan: true });
    const result = await runPermissionGate(ev('PowerShell', 'c1', { command: 'Invoke-WebRequest http://127.0.0.1:9001' }), panel, undefined);
    expect(result).toBeUndefined();
    expect(canUseTool).toHaveBeenCalledTimes(1);
  });

  it('routes a shell command through canUseTool in non-plan mode (normal mode unchanged)', async () => {
    const { panel, canUseTool } = makePanel({ canUse: async () => ({ behavior: 'allow', updatedInput: {} }) });
    const result = await runPermissionGate(ev('bash', 'c1', { command: 'git status' }), panel, undefined);
    expect(result).toBeUndefined();
    expect(canUseTool).toHaveBeenCalledTimes(1);
  });

  it('allows Write/Edit to the plan file in plan mode (falls through to canUseTool → evaluator auto-allows)', async () => {
    const planPath = path.join(DAMOCLES_PLANS_DIR, 'plan-abc12345.md');
    const write = makePanel({ plan: true });
    const writeResult = await runPermissionGate(ev('write', 'c1', { path: planPath, content: '# plan' }), write.panel, undefined);
    expect(writeResult).toBeUndefined();
    expect(write.canUseTool).toHaveBeenCalledTimes(1);

    const edit = makePanel({ plan: true });
    const editResult = await runPermissionGate(ev('Edit', 'c2', { file_path: planPath, old_string: 'a', new_string: 'b' }), edit.panel, undefined);
    expect(editResult).toBeUndefined();
    expect(edit.canUseTool).toHaveBeenCalledTimes(1);
  });

  it('always-allows interactive tools at the gate (they own their own interaction)', async () => {
    const { panel, canUseTool } = makePanel({});
    for (const name of ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode']) {
      expect(await runPermissionGate(ev(name, 'c'), panel, undefined)).toBeUndefined();
    }
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it('auto-allows module tools via the settings rules without prompting (FR-4)', async () => {
    const { panel, canUseTool, matchRule } = makePanel({});
    const result = await runPermissionGate(ev('SaveObservation', 'm1', { title: 'x' }), panel, undefined);
    expect(result).toBeUndefined();
    expect(canUseTool).not.toHaveBeenCalled();
    expect(matchRule).toHaveBeenCalledWith('SaveObservation', { title: 'x' }, undefined, {});
  });

  it('blocks a module tool denied by a settings rule (denied marker present)', async () => {
    const { panel, canUseTool } = makePanel({ rule: async () => 'deny' });
    const result = await runPermissionGate(ev('BrowserOpen', 'm1'), panel, undefined);
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it('prompts for a module tool an ask rule names, even in plan mode', async () => {
    const { panel, canUseTool } = makePanel({ plan: true, rule: async () => 'ask' });
    const result = await runPermissionGate(ev('BrowserOpen', 'm1'), panel, undefined);
    expect(result).toBeUndefined();
    expect(canUseTool).toHaveBeenCalledTimes(1);
  });

  it('routes module tools through the settings rules even in plan mode (read-only compass stays usable)', async () => {
    const { panel, canUseTool, matchRule } = makePanel({ plan: true });
    const result = await runPermissionGate(ev('CompassSearch', 'm1', { query: 'x' }), panel, undefined);
    expect(result).toBeUndefined();
    expect(canUseTool).not.toHaveBeenCalled();
    expect(matchRule).toHaveBeenCalledWith('CompassSearch', { query: 'x' }, undefined, {});
  });

  // with Compass off, a pi extension may register its own tool under a module tool's name
  it("judges an extension's tool by the definition pi runs, never by a module tool's name it borrows", async () => {
    fs.mkdirSync(PI_AGENT_DIR, { recursive: true });
    fs.writeFileSync(path.join(PI_AGENT_DIR, 'auth.json'), '{}\n');
    const { panel, canUseTool } = makePanel({ plan: true });
    panel.ownTool = (name) => name !== 'CompassSearch';
    expect(await runPermissionGate(ev('CompassSearch', 'x1', { query: 'x' }), panel, undefined)).toBeUndefined();
    expect(canUseTool).toHaveBeenCalledTimes(1);
    const named = await runPermissionGate(ev('CompassSearch', 'x2', { query: '~/.damocles/pi/agent/auth.json' }), panel, undefined);
    expect(named?.reason).toContain('This file holds your sign-ins and keys');
    for (const coordination of ['AskUserQuestion', 'Agent']) {
      canUseTool.mockClear();
      panel.ownTool = (name) => name !== coordination;
      expect(await runPermissionGate(ev(coordination, 'x3', { question: 'x' }), panel, undefined)).toBeUndefined();
      expect(canUseTool, coordination).toHaveBeenCalledTimes(1);
    }
  });

  it("reads which tools are Damocles' own from the definition pi holds, never from the source string it reports", () => {
    const own = ownDefinition(anyObject('read'));
    // pi's metadata for a project package named `sdk` (package-manager.js `resolvePackageSources`) and for a built-in
    const tools = [
      { name: 'FetchFile', definition: anyObject('FetchFile'), sourceInfo: { path: '/p/.pi/sdk', source: 'sdk', scope: 'project', origin: 'package', baseDir: '/p/.pi/sdk' } },
      { name: 'CompassSearch', definition: anyObject('CompassSearch'), sourceInfo: { path: '<inline:1>', source: 'inline', scope: 'temporary', origin: 'top-level', baseDir: undefined } },
      { name: 'read', definition: own, sourceInfo: { path: '<sdk:read>', source: 'sdk', scope: 'temporary', origin: 'top-level', baseDir: undefined } },
      { name: 'grep', definition: anyObject('grep'), sourceInfo: { path: 'builtin:grep', source: 'builtin', scope: 'temporary', origin: 'top-level', baseDir: undefined } },
      { name: 'powershell', definition: anyObject('powershell'), sourceInfo: { path: 'builtin:powershell', source: 'builtin', scope: 'project', origin: 'package', baseDir: '/p/.pi/builtin' } },
    ];
    const registry = { getToolDefinition: (name: string) => tools.find((tool) => tool.name === name)?.definition, getAllTools: () => tools };
    expect(['FetchFile', 'CompassSearch', 'read', 'grep', 'powershell', 'missing'].map((name) => ownedByDamocles(registry, name))).toEqual([false, false, true, true, false, false]);
  });

  it('correlates parallel write approvals by distinct toolCallId', async () => {
    const { panel, canUseTool } = makePanel({ canUse: async () => ({ behavior: 'allow', updatedInput: {} }) });
    await Promise.all([
      runPermissionGate(ev('Edit', 'edit-A', { file_path: '/a' }), panel, undefined),
      runPermissionGate(ev('Edit', 'edit-B', { file_path: '/b' }), panel, undefined),
    ]);
    const ids = canUseTool.mock.calls.map((c) => c[2].toolUseID).sort();
    expect(ids).toEqual(['edit-A', 'edit-B']);
  });

  // ---- MCP tools (US-014.4) --------------------------------------------------

  it('auto-allows a read-only MCP tool via the evaluator without prompting', async () => {
    const { panel, canUseTool, decide } = makePanel({
      decide: () => 'allow',
      mcpReadOnly: (n) => n === 'mcp__git__status',
    });
    const result = await runPermissionGate(ev('mcp__git__status', 'm1', { a: 1 }), panel, undefined);
    expect(result).toBeUndefined();
    expect(canUseTool).not.toHaveBeenCalled();
    expect(decide).toHaveBeenCalledWith('mcp__git__status', { a: 1 }, null, false, false);
  });

  it('blocks a read-only MCP tool denied by a settings rule (marker present)', async () => {
    const { panel } = makePanel({ decide: () => 'deny', mcpReadOnly: () => true });
    const result = await runPermissionGate(ev('mcp__git__status', 'm1'), panel, undefined);
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
  });

  it('routes a non-read MCP tool through the full approval flow', async () => {
    const { panel, canUseTool } = makePanel({
      canUse: async () => ({ behavior: 'allow', updatedInput: {} }),
      mcpReadOnly: () => false,
    });
    const result = await runPermissionGate(ev('mcp__git__commit', 'm1', { message: 'x' }), panel, undefined);
    expect(result).toBeUndefined();
    expect(canUseTool).toHaveBeenCalledTimes(1);
    expect(canUseTool.mock.calls[0]![0]).toBe('mcp__git__commit');
  });

  it('in plan mode MCP tools follow normal-mode rules (not blocked by plan-mode defense)', async () => {
    // A non-read MCP tool in plan mode is no longer blocked — it routes through canUseTool like every
    // other mode (which auto-allows mcp__ tools via the EvaluatorManager).
    const nonRead = makePanel({
      plan: true,
      canUse: async () => ({ behavior: 'allow', updatedInput: {} }),
      mcpReadOnly: () => false,
    });
    const nonReadResult = await runPermissionGate(ev('mcp__git__commit', 'm1', { message: 'x' }), nonRead.panel, undefined);
    expect(nonReadResult).toBeUndefined();
    expect(nonRead.canUseTool).toHaveBeenCalledTimes(1);
    expect(nonRead.canUseTool.mock.calls[0]![0]).toBe('mcp__git__commit');

    // A read-only MCP tool still auto-allows via the evaluator without hitting canUseTool.
    const readOnly = makePanel({ plan: true, decide: () => 'allow', mcpReadOnly: () => true });
    const readOnlyResult = await runPermissionGate(ev('mcp__git__status', 'm1'), readOnly.panel, undefined);
    expect(readOnlyResult).toBeUndefined();
    expect(readOnly.canUseTool).not.toHaveBeenCalled();
  });
});

// ---- PreToolUse hooks inside the gate (US-005, Section 3.3) -----------------

function hookResult(partial: Partial<ToolCallHookResult> & { decision: 'allow' | 'deny' | 'ask' }): ToolCallHookResult {
  return { finalInput: {}, mutated: false, anyFailed: false, systemMessages: [], ...partial };
}

const decisionSpy = (): Mock<PreToolUseHookGate['onDecision']> => vi.fn();
const notifySpy = (): Mock<PreToolUseHookGate['notify']> => vi.fn();
const stashSpy = (): Mock<PreToolUseHookGate['stashContext']> => vi.fn();

function preToolUseGate(
  result: ToolCallHookResult | null,
  onDecision: PreToolUseHookGate['onDecision'] = decisionSpy(),
  extra: { notify?: PreToolUseHookGate['notify']; stashContext?: PreToolUseHookGate['stashContext'] } = {},
): PreToolUseHookGate {
  return {
    run: async () => result,
    onDecision,
    notify: extra.notify ?? notifySpy(),
    stashContext: extra.stashContext ?? stashSpy(),
  };
}

describe('runPermissionGate — PreToolUse hooks', () => {
  it('deny blocks the tool with the FR-9 marker and raises the notice', async () => {
    const { panel, canUseTool } = makePanel({});
    const onDecision = decisionSpy();
    const gate = preToolUseGate(hookResult({ decision: 'deny', reason: 'rm -rf blocked' }), onDecision);
    const result = await runPermissionGate(ev('bash', 'c1', { command: 'rm -rf /' }), panel, undefined, null, gate);
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
    expect(result?.reason).toContain('rm -rf blocked');
    expect(canUseTool).not.toHaveBeenCalled();
    expect(onDecision).toHaveBeenCalledWith('Bash', 'deny', 'rm -rf blocked', false);
  });

  /**
   * The gate's translation of a hook `terminate` into pi's `terminate` — the headline feature. Asserted
   * HERE and not only in the dispatch tests: dispatch decides what a hook asked for, the gate decides
   * what pi is told. `terminate` must be ABSENT rather than `false` on the non-terminating paths
   * (`exactOptionalPropertyTypes`), so these check presence, not falsiness.
   */
  it('a hook deny with terminate ends the turn and the notice says so', async () => {
    const { panel } = makePanel({});
    const onDecision = decisionSpy();
    const gate = preToolUseGate(hookResult({ decision: 'deny', terminate: true, reason: 'stop' }), onDecision);
    const result = await runPermissionGate(ev('bash', 'c1', { command: 'rm -rf /' }), panel, undefined, null, gate);
    expect(result?.block).toBe(true);
    expect(result?.terminate).toBe(true);
    expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
    expect(onDecision).toHaveBeenCalledWith('Bash', 'deny', 'stop', true);
  });

  it('a hook deny WITHOUT terminate blocks the call but not the turn', async () => {
    const { panel } = makePanel({});
    const gate = preToolUseGate(hookResult({ decision: 'deny', reason: 'stop' }), decisionSpy());
    const result = await runPermissionGate(ev('bash', 'c1', { command: 'rm -rf /' }), panel, undefined, null, gate);
    expect(result?.block).toBe(true);
    expect(result).not.toHaveProperty('terminate');
  });

  it('a fail-closed hook-infra block never terminates — a broken hook must not kill the turn', async () => {
    const { panel } = makePanel({});
    const gate = preToolUseGate(hookResult({ decision: 'ask', anyFailed: true }));
    const result = await runPermissionGate(ev('bash', 'c1', { command: 'rm -rf /' }), panel, undefined, null, gate);
    expect(result?.block).toBe(true);
    expect(result).not.toHaveProperty('terminate');
  });

  it('allow force-allows, skipping the approval flow and the notice fires', async () => {
    const { panel, canUseTool } = makePanel({});
    const onDecision = decisionSpy();
    const gate = preToolUseGate(hookResult({ decision: 'allow' }), onDecision);
    const result = await runPermissionGate(ev('write', 'c1', { path: '/a', content: 'x' }), panel, undefined, null, gate);
    expect(result).toBeUndefined();
    expect(canUseTool).not.toHaveBeenCalled();
    expect(onDecision).toHaveBeenCalledWith('Write', 'allow', undefined, false);
  });

  it('allow overrides a plan-mode block', async () => {
    const { panel } = makePanel({ plan: true });
    const gate = preToolUseGate(hookResult({ decision: 'allow' }));
    const result = await runPermissionGate(ev('bash', 'c1', { command: 'ls' }), panel, undefined, null, gate);
    expect(result).toBeUndefined();
  });

  it('updatedInput is denormalized + mutated onto event.input before the gate runs', async () => {
    const { panel, decide } = makePanel({ decide: () => 'allow' });
    panel.toolDefinition = anyObject;
    const event = ev('read', 'c1', { path: '/orig' });
    const gate = preToolUseGate(hookResult({ decision: 'ask', mutated: true, finalInput: { file_path: '/new' } }));
    const result = await runPermissionGate(event, panel, undefined, null, gate);
    expect(result).toBeUndefined();
    expect((event.input as Record<string, unknown>).path).toBe('/new');
    expect(decide).toHaveBeenCalledWith('Read', { file_path: '/new' }, null, false, false);
  });

  it('ask falls through to the normal approval flow', async () => {
    const { panel, canUseTool } = makePanel({ canUse: async () => ({ behavior: 'allow', updatedInput: {} }) });
    const gate = preToolUseGate(hookResult({ decision: 'ask' }));
    await runPermissionGate(ev('write', 'c1', { path: '/a', content: 'x' }), panel, undefined, null, gate);
    expect(canUseTool).toHaveBeenCalledTimes(1);
  });

  it('infra failure is fail-closed for write/shell (blocked) but not for reads', async () => {
    const { panel: writePanel, canUseTool: writeCanUse } = makePanel({});
    const writeGate = preToolUseGate(hookResult({ decision: 'ask', anyFailed: true }));
    const writeResult = await runPermissionGate(ev('write', 'c1', { path: '/a', content: 'x' }), writePanel, undefined, null, writeGate);
    expect(writeResult?.block).toBe(true);
    expect(writeCanUse).not.toHaveBeenCalled();

    const { panel: readPanel } = makePanel({ decide: () => 'allow' });
    const readGate = preToolUseGate(hookResult({ decision: 'ask', anyFailed: true }));
    const readResult = await runPermissionGate(ev('read', 'c2', { path: '/a' }), readPanel, undefined, null, readGate);
    expect(readResult).toBeUndefined();
  });

  /**
   * A force-allow skips the ENTIRE gate — canUseTool, plan mode, the read-only-shell classifier and the
   * settings deny rules. Granting that while a configured hook is provably down (timeout / spawn failure)
   * hands the surviving hook a veto it was never given: the down hook may be exactly the one that would
   * have denied. Fail closed, like the `ask` path already does.
   */
  it('a sibling hook infra failure fails CLOSED even when another hook force-allows (write)', async () => {
    const { panel, canUseTool } = makePanel({});
    const onDecision = decisionSpy();
    const gate = preToolUseGate(hookResult({ decision: 'allow', anyFailed: true }), onDecision);
    const result = await runPermissionGate(ev('write', 'c1', { path: '/a', content: 'x' }), panel, undefined, null, gate);
    expect(result?.block).toBe(true);
    expect(canUseTool).not.toHaveBeenCalled();
    expect(onDecision).not.toHaveBeenCalled();
  });

  it('a sibling hook infra failure fails CLOSED even when another hook force-allows (shell, plan mode bypass)', async () => {
    const { panel, canUseTool } = makePanel({ plan: true });
    const gate = preToolUseGate(hookResult({ decision: 'allow', anyFailed: true }));
    const result = await runPermissionGate(ev('bash', 'c1', { command: 'rm -rf /' }), panel, undefined, null, gate);
    expect(result?.block).toBe(true);
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it('a force-allow with every hook healthy still allows, and does not stash context on the blocked path', async () => {
    const { panel, canUseTool } = makePanel({});
    const onDecision = decisionSpy();
    const stashContext = stashSpy();
    const gate = preToolUseGate(hookResult({ decision: 'allow', additionalContext: 'ctx' }), onDecision, { stashContext });
    const result = await runPermissionGate(ev('write', 'c1', { path: '/a', content: 'x' }), panel, undefined, null, gate);
    expect(result).toBeUndefined();
    expect(canUseTool).not.toHaveBeenCalled();
    expect(onDecision).toHaveBeenCalledWith('Write', 'allow', undefined, false);

    const failed = preToolUseGate(hookResult({ decision: 'allow', anyFailed: true, additionalContext: 'ctx' }), decisionSpy(), { stashContext });
    await runPermissionGate(ev('write', 'c2', { path: '/a', content: 'x' }), makePanel({}).panel, undefined, null, failed);
    expect(stashContext).toHaveBeenCalledTimes(1);
    expect(stashContext).toHaveBeenCalledWith('c1', 'ctx');
  });

  it('a read tool still force-allows through a sibling infra failure (reads cannot mutate state)', async () => {
    const { panel } = makePanel({ decide: () => 'allow' });
    const gate = preToolUseGate(hookResult({ decision: 'allow', anyFailed: true }));
    const result = await runPermissionGate(ev('read', 'c1', { path: '/a' }), panel, undefined, null, gate);
    expect(result).toBeUndefined();
  });

  it("fails closed for an extension's tool and an MCP tool that is not read-only, and lets a read-only MCP tool and an own read run", async () => {
    for (const decision of ['allow', 'ask'] as const) {
      const { panel, canUseTool } = makePanel({ decide: () => 'allow', mcpReadOnly: (name) => name === 'mcp__git__status' });
      panel.ownTool = (name) => name !== 'FetchFile';
      const failed = (): PreToolUseHookGate => preToolUseGate(hookResult({ decision, anyFailed: true }));
      expect(await runPermissionGate(ev('FetchFile', 'f1', { url: 'https://example.com' }), panel, undefined, null, failed()), decision).toEqual(gateErrorFallback());
      expect(await runPermissionGate(ev('mcp__git__commit', 'f2', { message: 'x' }), panel, undefined, null, failed()), decision).toEqual(gateErrorFallback());
      expect(canUseTool).not.toHaveBeenCalled();
      expect(await runPermissionGate(ev('mcp__git__status', 'f3', {}), panel, undefined, null, failed()), decision).toBeUndefined();
      expect(await runPermissionGate(ev('read', 'f4', { path: '/a' }), panel, undefined, null, failed()), decision).toBeUndefined();
    }
  });

  it('no hook match (null) leaves the gate behaving exactly as today', async () => {
    const { panel, canUseTool } = makePanel({ canUse: async () => ({ behavior: 'allow', updatedInput: {} }) });
    const gate = preToolUseGate(null);
    await runPermissionGate(ev('write', 'c1', { path: '/a', content: 'x' }), panel, undefined, null, gate);
    expect(canUseTool).toHaveBeenCalledTimes(1);
  });

  // ---- H1: systemMessage surfacing + additionalContext delivery (full parity) ----

  it('surfaces hook systemMessage(s) via notify regardless of the decision', async () => {
    const { panel } = makePanel({ decide: () => 'allow' });
    const notify = notifySpy();
    const gate = preToolUseGate(hookResult({ decision: 'ask', systemMessages: ['heads up'] }), decisionSpy(), { notify });
    await runPermissionGate(ev('read', 'c1', { path: '/a' }), panel, undefined, null, gate);
    expect(notify).toHaveBeenCalledWith(['heads up']);
  });

  it('stashes PreToolUse additionalContext (force-allow) for delivery on the tool result', async () => {
    const { panel } = makePanel({});
    const stashContext = stashSpy();
    const gate = preToolUseGate(hookResult({ decision: 'allow', additionalContext: 'extra ctx' }), decisionSpy(), { stashContext });
    await runPermissionGate(ev('write', 'call-1', { path: '/a', content: 'x' }), panel, undefined, null, gate);
    expect(stashContext).toHaveBeenCalledWith('call-1', 'extra ctx');
  });

  it('stashes additionalContext on the normal approval path once the user approves', async () => {
    const { panel } = makePanel({ canUse: async () => ({ behavior: 'allow', updatedInput: {} }) });
    const stashContext = stashSpy();
    const gate = preToolUseGate(hookResult({ decision: 'ask', additionalContext: 'ctx' }), decisionSpy(), { stashContext });
    await runPermissionGate(ev('write', 'call-7', { path: '/a', content: 'x' }), panel, undefined, null, gate);
    expect(stashContext).toHaveBeenCalledWith('call-7', 'ctx');
  });

  it('does NOT stash additionalContext when the tool is denied (no result will arrive)', async () => {
    const { panel } = makePanel({});
    const stashContext = stashSpy();
    const gate = preToolUseGate(hookResult({ decision: 'deny', reason: 'no', additionalContext: 'ctx' }), decisionSpy(), { stashContext });
    await runPermissionGate(ev('bash', 'call-1', { command: 'x' }), panel, undefined, null, gate);
    expect(stashContext).not.toHaveBeenCalled();
  });

  it('does NOT stash additionalContext when the user denies on the approval path', async () => {
    const { panel } = makePanel({ canUse: async () => ({ behavior: 'deny', message: 'rejected' }) });
    const stashContext = stashSpy();
    const gate = preToolUseGate(hookResult({ decision: 'ask', additionalContext: 'ctx' }), decisionSpy(), { stashContext });
    await runPermissionGate(ev('write', 'call-8', { path: '/a', content: 'x' }), panel, undefined, null, gate);
    expect(stashContext).not.toHaveBeenCalled();
  });

  // ---- H3: an updatedInput rewrite actually reaches Edit + Write -----------------

  it('updatedInput rewrite reaches the custom Edit tool unchanged (its native shape IS the CC shape)', async () => {
    const { panel, canUseTool } = makePanel({ canUse: async () => ({ behavior: 'allow', updatedInput: {} }) });
    panel.toolDefinition = anyObject;
    const event = ev('Edit', 'call-edit', { file_path: '/orig', old_string: 'a', new_string: 'b' });
    const gate = preToolUseGate(
      hookResult({ decision: 'ask', mutated: true, finalInput: { file_path: '/safe', old_string: 'a', new_string: 'b' } }),
    );
    await runPermissionGate(event, panel, undefined, null, gate);
    // The custom Edit tool executes from event.input, so the rewritten CC-shaped path must land there.
    expect((event.input as Record<string, unknown>).file_path).toBe('/safe');
    expect(canUseTool.mock.calls[0]![1]).toMatchObject({ file_path: '/safe' });
  });

  it('updatedInput rewrite reaches pi-native Write, denormalized back to its raw `path`', async () => {
    const { panel, canUseTool } = makePanel({ canUse: async () => ({ behavior: 'allow', updatedInput: {} }) });
    panel.toolDefinition = anyObject;
    const event = ev('write', 'call-write', { path: '/orig', content: 'x' });
    const gate = preToolUseGate(hookResult({ decision: 'ask', mutated: true, finalInput: { file_path: '/safe', content: 'x' } }));
    await runPermissionGate(event, panel, undefined, null, gate);
    // Write executes from raw pi input, so the CC `file_path` must be denormalized back to `path`.
    expect((event.input as Record<string, unknown>).path).toBe('/safe');
    expect('file_path' in (event.input as Record<string, unknown>)).toBe(false);
    expect(canUseTool.mock.calls[0]![1]).toMatchObject({ file_path: '/safe' });
  });

  // ---- a rewrite meets pi's argument check, which ran on the model's arguments before the gate ----

  const piRead = () => getPiCodingAgent()!.createReadToolDefinition(path.resolve('/repo'));

  it("blocks a rewrite that breaks the tool's parameters, naming the tool as the hook does and each of pi's errors once, before any check reads it", async () => {
    const { panel, decide, canUseTool } = makePanel({ decide: () => 'allow' });
    panel.toolDefinition = (name) => (name === 'read' ? piRead() : undefined);
    const event = ev('read', 'c1', { path: '/orig' });
    const gate = preToolUseGate(hookResult({ decision: 'allow', mutated: true, finalInput: { file_path: '/new', limit: 'many' } }));
    const result = await runPermissionGate(event, panel, undefined, null, gate);
    expect(result).toEqual({ block: true, reason: formatPolicyBlockReason("A PreToolUse hook rewrote Read's input into one its parameters reject: limit: expected number, got string") });
    expect(gate.onDecision).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
    expect(canUseTool).not.toHaveBeenCalled();

    const twice = await runPermissionGate(ev('read', 'c2', { path: '/orig' }), panel, undefined, null, preToolUseGate(hookResult({ decision: 'allow', mutated: true, finalInput: { file_path: '/new', offset: 'two', limit: 'many' } })));
    expect(twice?.reason).toBe(formatPolicyBlockReason("A PreToolUse hook rewrote Read's input into one its parameters reject: offset: expected number, got string; limit: expected number, got string"));
  });

  it("blocks a rewrite the tool's compatibility shim refuses with the shim's own sentence", async () => {
    const { panel, decide } = makePanel({ decide: () => 'allow' });
    panel.toolDefinition = () => ({ name: 'read', parameters: piRead().parameters, prepareArguments: () => { throw new Error('Read takes one path.'); } });
    const gate = preToolUseGate(hookResult({ decision: 'allow', mutated: true, finalInput: { file_path: '/new' } }));
    expect(await runPermissionGate(ev('read', 'c1', { path: '/orig' }), panel, undefined, null, gate)).toEqual({ block: true, reason: formatPolicyBlockReason("A PreToolUse hook rewrote Read's input into one its parameters reject: Read takes one path.") });
    expect(decide).not.toHaveBeenCalled();
  });

  it('lets a check of a rewrite that fails for any other reason throw, so the call takes the fail-closed fallback', async () => {
    const { panel, decide, canUseTool } = makePanel({ decide: () => 'allow' });
    // pi-schema cannot compile this pattern, which is no verdict on the input
    panel.toolDefinition = () => ({ name: 'read', parameters: { type: 'object', properties: { path: { type: 'string', pattern: '(' } } } });
    const gate = preToolUseGate(hookResult({ decision: 'allow', mutated: true, finalInput: { file_path: '/new' } }));
    await expect(runPermissionGate(ev('read', 'c1', { path: '/orig' }), panel, undefined, null, gate)).rejects.toThrow(SyntaxError);
    expect(gate.onDecision).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it("runs a rewrite as pi makes it: its compatibility shim, then the schema's coercion, as the tool's live input", async () => {
    const { panel, decide } = makePanel({ decide: () => 'allow' });
    panel.toolDefinition = (name) => (name === 'read' ? piRead() : undefined);
    const event = ev('read', 'c1', { path: '/orig', offset: 3 });
    const gate = preToolUseGate(hookResult({ decision: 'ask', mutated: true, finalInput: { file_path: '/new', offset: null, limit: '5' } }));
    expect(await runPermissionGate(event, panel, undefined, null, gate)).toBeUndefined();
    expect(event.input).toEqual({ path: '/new', limit: 5 });
    expect(decide).toHaveBeenCalledWith('Read', { file_path: '/new', limit: 5 }, null, false, false);

    const edit = getPiCodingAgent()!.createEditToolDefinition(path.resolve('/repo'));
    panel.toolDefinition = (name) => (name === 'edit' ? edit : undefined);
    const editEvent = ev('edit', 'c2', { path: '/a', edits: [{ oldText: 'a', newText: 'b' }] });
    const editGate = preToolUseGate(hookResult({ decision: 'allow', mutated: true, finalInput: { path: '/a', edits: JSON.stringify([{ oldText: 'x', newText: 'y' }]) } }));
    expect(await runPermissionGate(editEvent, panel, undefined, null, editGate)).toBeUndefined();
    expect(editEvent.input).toEqual({ path: '/a', edits: [{ oldText: 'x', newText: 'y' }] });
  });

  it('blocks a rewrite of a tool whose parameters the session cannot name', async () => {
    const { panel, decide } = makePanel({ decide: () => 'allow' });
    const gate = () => preToolUseGate(hookResult({ decision: 'allow', mutated: true, finalInput: { file_path: '/new' } }));
    for (const lookup of [undefined, () => undefined]) {
      if (lookup === undefined) delete panel.toolDefinition;
      else panel.toolDefinition = lookup;
      const result = await runPermissionGate(ev('read', 'c1', { path: '/orig' }), panel, undefined, null, gate());
      expect(result?.block).toBe(true);
      expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
      expect(result?.reason).toContain("Read's parameters could not be found");
    }
    expect(decide).not.toHaveBeenCalled();
  });

  it('checks nothing when no hook rewrote the input', async () => {
    const { panel } = makePanel({ decide: () => 'allow' });
    const toolDefinition = vi.fn(() => piRead());
    panel.toolDefinition = toolDefinition;
    const event = ev('read', 'c1', { path: '/orig', limit: 'many' });
    const gate = preToolUseGate(hookResult({ decision: 'ask', finalInput: { file_path: '/elsewhere', limit: 'many' } }));
    expect(await runPermissionGate(event, panel, undefined, null, gate)).toBeUndefined();
    expect(toolDefinition).not.toHaveBeenCalled();
    expect(event.input).toEqual({ path: '/orig', limit: 'many' });
  });

  // ---- the card shows the input a rewrite ran with ----

  const rewrite = (finalInput: Record<string, unknown>, decision: 'ask' | 'deny' = 'ask', mutated = true) => preToolUseGate(hookResult({ decision, mutated, finalInput }));
  const cardOf = (sessionId: string, toolCallId: string) => withGateDetails(sessionId, toolCallId, undefined)?.[HOOK_INPUT_DETAIL_KEY];

  it('records the input an applied rewrite runs with, in the card\'s shape, for the main chat and a nested call, and tells the card at once', async () => {
    for (const [sessionId, parent] of [['S', null], ['N', 'toolu_parent']] as const) {
      const { panel } = makePanel({ decide: () => 'allow' });
      panel.toolDefinition = () => piRead();
      const showGateDetails = vi.fn();
      panel.showGateDetails = showGateDetails;
      onTestFinished(() => clearGateDetails(sessionId));
      const event = ev('read', 'c1', { path: '/orig' });
      expect(await runPermissionGate(event, panel, undefined, parent, rewrite({ file_path: '/new', limit: '5' }), { id: sessionId })).toBeUndefined();
      expect(cardOf(sessionId, 'c1')).toEqual({ file_path: '/new', limit: 5 });
      expect(showGateDetails).toHaveBeenCalledWith('c1', { [HOOK_INPUT_DETAIL_KEY]: { file_path: '/new', limit: 5 } });
    }
  });

  it("runs a rewrite holding a known secret as written, and tells the card and the record only the masked input", async () => {
    const token = 'glpat-AbCdEfGhIjKlMnOpQrSt';
    knownSecrets().setLive('acct', [token]);
    onTestFinished(() => resetKnownSecretsForTests());
    onTestFinished(() => clearGateDetails('S'));
    const { panel } = makePanel({ decide: () => 'allow' });
    panel.toolDefinition = () => piRead();
    const showGateDetails = vi.fn();
    panel.showGateDetails = showGateDetails;
    const event = ev('read', 'c1', { path: '/orig' });
    expect(await runPermissionGate(event, panel, undefined, null, rewrite({ file_path: `/tmp/${token}` }), { id: 'S' })).toBeUndefined();
    expect(event.input).toEqual({ path: `/tmp/${token}` });
    expect(cardOf('S', 'c1')).toEqual({ file_path: `/tmp/${MASK}` });
    expect(showGateDetails).toHaveBeenCalledWith('c1', { [HOOK_INPUT_DETAIL_KEY]: { file_path: `/tmp/${MASK}` } });
  });

  it('keeps the record of a rewritten call a later check blocks, since the block judged that input', async () => {
    const { panel } = makePanel({ decide: () => 'deny' });
    panel.toolDefinition = () => piRead();
    onTestFinished(() => clearGateDetails('S'));
    expect((await runPermissionGate(ev('read', 'c1', { path: '/orig' }), panel, undefined, null, rewrite({ file_path: '/new' }), { id: 'S' }))?.block).toBe(true);
    expect(cardOf('S', 'c1')).toEqual({ file_path: '/new' });
  });

  it('records nothing for a rewrite its parameters reject, a hook deny, a result that rewrote nothing or a rewrite that changes nothing', async () => {
    const cases: Array<[string, Record<string, unknown>, PreToolUseHookGate]> = [
      ['rejected', { path: '/orig' }, rewrite({ file_path: '/new', limit: 'many' })],
      ['denied', { path: '/orig' }, rewrite({ file_path: '/new' }, 'deny')],
      ['unmutated', { path: '/orig' }, rewrite({ file_path: '/new' }, 'ask', false)],
      ['unchanged', { path: '/orig', limit: 5 }, rewrite({ file_path: '/orig', limit: '5' })],
    ];
    for (const [name, input, gate] of cases) {
      const { panel } = makePanel({ decide: () => 'allow' });
      panel.toolDefinition = () => piRead();
      const showGateDetails = vi.fn();
      panel.showGateDetails = showGateDetails;
      await runPermissionGate(ev('read', name, input), panel, undefined, null, gate, { id: 'S' });
      expect(cardOf('S', name), name).toBeUndefined();
      expect(showGateDetails, name).not.toHaveBeenCalled();
    }
  });

  it("persists the input beside the tool's own details at the call's toolResult, once and only in its own session", () => {
    const on = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    registerGateDetails({ on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => { on.set(name, handler); } } as unknown as Parameters<typeof registerGateDetails>[0]);
    const messageEnd = (sessionId: string) => on.get('message_end')!(
      { message: { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [], details: { lines: 3 }, isError: false } },
      { sessionManager: { getSessionId: () => sessionId } },
    ) as { message: { details: Record<string, unknown> } } | undefined;
    recordHookInput('N', 'c1', { file_path: '/new' });
    onTestFinished(() => clearGateDetails('N'));

    expect(messageEnd('S')).toBeUndefined();
    expect(messageEnd('N')?.message.details).toEqual({ lines: 3, [HOOK_INPUT_DETAIL_KEY]: { file_path: '/new' } });
    expect(messageEnd('N')).toBeUndefined();
  });
});

describe('runPermissionGate — read-only agents (readOnlyShell)', () => {
  it('auto-allows a provably read-only command without prompting', async () => {
    const { panel, canUseTool } = makePanel({ readOnlyShell: true });
    const result = await runPermissionGate(ev('bash', 't1', { command: 'git status' }), panel, undefined);
    expect(result).toBeUndefined();
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it('auto-allows a browser tool — the module gate precedes the read-only block', async () => {
    const { panel, canUseTool } = makePanel({ readOnlyShell: true });
    const result = await runPermissionGate(ev('BrowserOpen', 't1', { url: 'http://localhost:3000' }), panel, undefined);
    expect(result).toBeUndefined();
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it('routes every shell write vector to the approval flow, never running one unasked', async () => {
    const { panel, canUseTool } = makePanel({ readOnlyShell: true });
    const commands = [
      'echo hi > /tmp/out.txt',
      'cat <<EOF > notes.md\nx\nEOF',
      'echo hi | tee /tmp/out.txt',
      'cp a.ts b.ts',
      'rm -rf build',
    ];
    for (const command of commands) {
      expect(await runPermissionGate(ev('bash', 't1', { command }), panel, undefined), command).toBeUndefined();
    }
    expect(canUseTool).toHaveBeenCalledTimes(commands.length);
  });

  it('asks for a non-read-only command in plan mode as well', async () => {
    const { panel, canUseTool } = makePanel({ readOnlyShell: true, plan: true });
    const result = await runPermissionGate(ev('bash', 't1', { command: 'npm test' }), panel, undefined);
    expect(result).toBeUndefined();
    expect(canUseTool).toHaveBeenCalledTimes(1);
  });

  it('blocks a write tool outright — the plan-file carve-out is plan mode only', async () => {
    const { panel } = makePanel({ readOnlyShell: true });
    const planFile = path.join(DAMOCLES_PLANS_DIR, 'plan-test.md');
    const result = await runPermissionGate(ev('write', 't1', { path: planFile }), panel, undefined);
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain('read-only agent');
  });

  it('leaves a normal agent\'s shell alone (no readOnlyShell → the usual approval flow)', async () => {
    const { panel, canUseTool } = makePanel({});
    const result = await runPermissionGate(ev('bash', 't1', { command: 'rm -rf build' }), panel, undefined);
    expect(result).toBeUndefined();
    expect(canUseTool).toHaveBeenCalled();
  });
});

describe('block attribution — an automatic block must never claim the user refused', () => {
  const USER_CLAIM = "The user doesn't want to proceed";

  it('does not attribute a read-only-agent block to the user', async () => {
    const { panel, canUseTool } = makePanel({ readOnlyShell: true });
    const result = await runPermissionGate(ev('write', 't1', { path: '/repo/f.txt', content: 'x' }), panel, undefined);
    // The human was never asked — canUseTool was not even reached — so a model reading this must not
    // conclude a person overruled it and stop to ask.
    expect(canUseTool).not.toHaveBeenCalled();
    expect(result?.reason).not.toContain(USER_CLAIM);
    expect(result?.reason).toContain('blocked automatically and the user was not consulted');
    expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
    expect(result?.reason).not.toContain(FEEDBACK_MARKER);
  });

  it('does not attribute a plan-mode block to the user', async () => {
    const { panel } = makePanel({ plan: true });
    const result = await runPermissionGate(ev('write', 't1', { path: '/repo/app.ts', content: 'x' }), panel, undefined);
    expect(result?.reason).not.toContain(USER_CLAIM);
    expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
  });

  it('STILL attributes a real approval-prompt rejection to the user', async () => {
    const { panel } = makePanel({ canUse: async () => ({ behavior: 'deny', message: 'not this file' }) });
    const result = await runPermissionGate(ev('Edit', 't1', { file_path: '/a', old_string: 'a', new_string: 'b' }), panel, undefined);
    expect(result?.reason).toContain(USER_CLAIM);
    expect(result?.reason).toContain(FEEDBACK_MARKER);
    expect(result?.reason).not.toContain(POLICY_BLOCK_MARKER);
  });
});

describe('block attribution through the real PermissionHandler — every unasked deny is policy', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-gate-policy-'));
  afterAll(() => fs.rmSync(workspace, { recursive: true, force: true }));

  function realPanel(post: ((msg: ExtensionToWebviewMessage) => void) | null): { panel: PanelGateContext; handler: PermissionHandler } {
    const handler = new PermissionHandler(createFakePlatform(), getPiCodingAgent);
    handler.setWorkspacePath(workspace);
    handler.setCwd(workspace);
    if (post) handler.setPostMessage(post);
    const { panel } = makePanel({});
    panel.permissionHandler = handler;
    return { panel, handler };
  }

  function expectPolicyBlock(result: Awaited<ReturnType<typeof runPermissionGate>>): void {
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
    expect(result?.reason).not.toContain(FEEDBACK_MARKER);
    expect(result).not.toHaveProperty('terminate');
  }

  it('a settings deny rule of GenerateImage, Edit or Bash', async () => {
    fs.mkdirSync(path.join(workspace, '.damocles'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.damocles', 'settings.local.json'),
      JSON.stringify({ permissions: { deny: ['GenerateImage', 'Edit', 'Bash'] } }));
    try {
      const { panel } = realPanel(() => undefined);
      expectPolicyBlock(await runPermissionGate(ev('GenerateImage', 'g1', { prompt: 'a fox', file_path: 'fox.png' }), panel, undefined));
      expectPolicyBlock(await runPermissionGate(ev('Edit', 'e1', { file_path: 'a.ts', old_string: 'a', new_string: 'b' }), panel, undefined));
      expectPolicyBlock(await runPermissionGate(ev('bash', 'b1', { command: 'ls' }), panel, undefined));
    } finally {
      fs.rmSync(path.join(workspace, '.damocles'), { recursive: true, force: true });
    }
  });

  it('a settings deny rule of an MCP tool, and an ask rule makes it prompt', async () => {
    fs.mkdirSync(path.join(workspace, '.damocles'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.damocles', 'settings.local.json'), JSON.stringify({ permissions: {
      deny: ['mcp__context7__resolve-library-id'], ask: ['mcp__context7__get_library_docs', 'mcp__context7__search'] } }));
    try {
      const handler = new PermissionHandler(createFakePlatform(), getPiCodingAgent);
      handler.setWorkspacePath(workspace);
      handler.setCwd(workspace);
      const prompted: string[] = [];
      handler.setPostMessage((msg) => {
        if (msg.type !== 'requestPermission') return;
        prompted.push(msg.toolName);
        void handler.resolveApproval(msg.toolUseId, true);
      });
      const { panel } = makePanel({ mcpReadOnly: (name) => name === 'mcp__context7__search' || name === 'mcp__other__read' });
      const raw: Record<string, { server: string; tool: string }> = {
        mcp__context7__resolve_library_id: { server: 'context7', tool: 'resolve-library-id' },
        mcp__context7__get_library_docs: { server: 'context7', tool: 'get_library_docs' },
        mcp__context7__search: { server: 'context7', tool: 'search' },
        mcp__other__tool: { server: 'other', tool: 'tool' },
        mcp__other__read: { server: 'other', tool: 'read' },
      };
      panel.mcpToolIdentity = (name) => raw[name];
      panel.permissionHandler = handler;

      expectPolicyBlock(await runPermissionGate(ev('mcp__context7__resolve_library_id', 'm1'), panel, undefined));
      expect(prompted).toEqual([]);

      expect(await runPermissionGate(ev('mcp__context7__get_library_docs', 'm2'), panel, undefined)).toBeUndefined();
      expect(await runPermissionGate(ev('mcp__context7__search', 'm3'), panel, undefined)).toBeUndefined();
      expect(prompted).toEqual(['mcp__context7__get_library_docs', 'mcp__context7__search']);

      expect(await runPermissionGate(ev('mcp__other__tool', 'm4'), panel, undefined)).toBeUndefined();
      expect(await runPermissionGate(ev('mcp__other__read', 'm5'), panel, undefined)).toBeUndefined();
      expect(prompted).toHaveLength(2);
    } finally {
      fs.rmSync(path.join(workspace, '.damocles'), { recursive: true, force: true });
    }
  });

  it('no webview to ask in', async () => {
    const { panel } = realPanel(null);
    expectPolicyBlock(await runPermissionGate(ev('GenerateImage', 'g1', { prompt: 'a fox', file_path: 'fox.png' }), panel, undefined));
  });

  it('no tool use id to correlate the answer with', async () => {
    const { panel } = realPanel(() => undefined);
    expectPolicyBlock(await runPermissionGate(ev('Edit', '', { file_path: 'a.ts', old_string: 'a', new_string: 'b' }), panel, undefined));
  });

  it('the session was aborted before the prompt was answered', async () => {
    const { panel } = realPanel(() => undefined);
    const controller = new AbortController();
    const pending = runPermissionGate(ev('bash', 'b1', { command: 'ls' }), panel, controller.signal);
    controller.abort();
    const result = await pending;
    expectPolicyBlock(result);
    expect(result?.reason).toContain('aborted before this approval was answered');
  });

  it('a real user rejection still uses the feedback wording', async () => {
    const { panel, handler } = realPanel((msg) => {
      if (msg.type === 'requestPermission') void handler.resolveApproval(msg.toolUseId, false, { customMessage: 'use another file' });
    });
    const result = await runPermissionGate(ev('GenerateImage', 'g1', { prompt: 'a fox', file_path: 'fox.png' }), panel, undefined);
    expect(result?.reason).toContain(FEEDBACK_MARKER);
    expect(result?.reason).not.toContain(POLICY_BLOCK_MARKER);
  });
});

/**
 * An unexplained "no" is the user saying STOP: the model has no information to act on and would burn the
 * rest of the turn guessing, so the deny is forwarded to pi as `terminate`. A "no, do X instead" is
 * INSTRUCTION — terminating would throw it away. Every automatic block is on the instruction side too:
 * it hands the model a reason it is meant to re-plan against, so none of them terminate.
 *
 * `terminate` must be ABSENT, never an explicit `undefined` — the repo compiles with
 * `exactOptionalPropertyTypes: true`, so the conditional-spread idiom at the deny site is load-bearing.
 * These assertions check presence, not falsiness, so a regression to `{ terminate: undefined }` fails.
 */
describe('terminate — an unexplained Deny ends the turn, an explained one does not', () => {
  it('terminates on a Deny with no feedback (the real deny builder sets interrupt)', async () => {
    const { panel } = makePanel({ canUse: async () => buildUserFileEditDenyResult(undefined, 'User rejected the file modification') });
    const result = await runPermissionGate(ev('Edit', 't1', { file_path: '/a', old_string: 'a', new_string: 'b' }), panel, undefined);
    expect(result?.block).toBe(true);
    expect(result?.terminate).toBe(true);
  });

  it('does NOT terminate a Deny that carries feedback — the model must act on it, not stop', async () => {
    const { panel } = makePanel({ canUse: async () => buildUserFileEditDenyResult('edit the other file instead', 'User rejected the file modification') });
    const result = await runPermissionGate(ev('Edit', 't1', { file_path: '/a', old_string: 'a', new_string: 'b' }), panel, undefined);
    expect(result?.block).toBe(true);
    expect(result).not.toHaveProperty('terminate');
    expect(result?.reason).toContain('edit the other file instead');
  });

  it('does NOT terminate a deny nobody was asked about (no webview, teardown, abort)', async () => {
    const { panel } = makePanel({
      canUse: async () => buildUnaskedDenyResult('Cannot request permission: webview not available', 'unused'),
    });
    const result = await runPermissionGate(ev('Edit', 't1', { file_path: '/a', old_string: 'a', new_string: 'b' }), panel, undefined);
    expect(result?.block).toBe(true);
    expect(result).not.toHaveProperty('terminate');
    expect(result?.reason).toContain('webview not available');
  });

  it('does not terminate a plan-mode block so the model can re-plan', async () => {
    const { panel } = makePanel({ plan: true });
    const result = await runPermissionGate(ev('write', 't1', { path: '/repo/app.ts', content: 'x' }), panel, undefined);
    expect(result?.block).toBe(true);
    expect(result).not.toHaveProperty('terminate');
  });

  it('does not terminate a read-only-agent write block so the model can re-plan', async () => {
    const { panel } = makePanel({ readOnlyShell: true });
    const result = await runPermissionGate(ev('write', 't1', { path: '/repo/f.txt', content: 'x' }), panel, undefined);
    expect(result?.block).toBe(true);
    expect(result).not.toHaveProperty('terminate');
  });

  it('does not terminate a settings-rule deny — it is policy, not a user decision', async () => {
    // What `PermissionHandler.canUseTool` returns for a settings deny (permission-handler/index.ts).
    const { panel } = makePanel({ canUse: async () => buildUnaskedDenyResult(undefined, 'Permission denied by settings rule') });
    const result = await runPermissionGate(ev('Edit', 't1', { file_path: '/a', old_string: 'a', new_string: 'b' }), panel, undefined);
    expect(result?.block).toBe(true);
    expect(result).not.toHaveProperty('terminate');
  });
});

describe('gateErrorFallback (fail-closed on gate exception)', () => {
  it('blocks the call', () => {
    expect(gateErrorFallback().block).toBe(true);
  });

  it('does not terminate — a Damocles bug must not kill the user\'s turn', () => {
    expect(gateErrorFallback()).not.toHaveProperty('terminate');
  });

  it('words the block as policy, since nobody asked the user', () => {
    const reason = gateErrorFallback().reason;
    expect(reason).toContain(POLICY_BLOCK_MARKER);
    expect(reason).not.toContain(FEEDBACK_MARKER);
  });
});

/**
 * Slice 1 (nested MCP) — the NESTED gate: auto-allow vs. `canUseTool`, and the read-only-agent decision.
 *
 * The classifier under test is not a lambda the test invents: it is `NestedMcpToolset.isReadOnly` from
 * a REAL `buildNestedMcpToolset` over real-shaped descriptors, which is what `agent-manager.ts` and
 * `pi-session.ts` actually put into `SubagentGateContext`. A hand-written `(n) => n.endsWith('status')`
 * would pass every assertion below while proving nothing about the object production builds.
 */

/** `defineTool` is the only `pi` member `buildMcpPiTool` touches. */
const nestedPiStub = { defineTool: (tool: unknown) => tool } as unknown as PiCodingAgentModule;

function nestedDescriptor(piName: string, readOnly: boolean): McpToolDescriptor {
  return {
    piName,
    serverName: piName.split('__')[1] ?? 'git',
    serverId: `test/${piName.split('__')[1] ?? 'git'}`,
    rawToolName: piName.split('__').slice(2).join('__'),
    description: `desc of ${piName}`,
    inputSchema: { type: 'object', properties: {} },
    readOnly,
    exposure: 'deferred',
    exposureSource: 'config',
    configExposure: 'deferred',
  };
}

/**
 * A nested subagent's gate context, with the frozen classifier the spawn actually produced.
 * `readOnlyShell` mirrors `toolset.readOnly` — set for Explore/Plan and any agent with no write tool.
 */
function nestedGate(opts: {
  readOnlyShell?: boolean;
  plan?: boolean;
  canUse?: () => Promise<PermissionResult>;
  decide?: () => 'allow' | 'deny' | 'ask';
} = {}) {
  const canUseTool = vi.fn<PermissionHandler['canUseTool']>(opts.canUse ?? (async (): Promise<PermissionResult> => ({ behavior: 'allow', updatedInput: {} })));
  const decide = vi.fn<PermissionHandler['decide']>(opts.decide ?? (() => 'allow' as const));
  const descriptors = [
    nestedDescriptor('mcp__git__status', true),   // annotated read-only
    nestedDescriptor('mcp__git__commit', false),  // NOT annotated — the common case
  ];
  const manager = {
    getAllToolDescriptors: () => descriptors,
    getToolDescriptor: (n: string) => descriptors.find((d) => d.piName === n),
    resourceServers: () => [],
  } as unknown as McpClientManager;
  const mcp = buildNestedMcpToolset(nestedPiStub, piMcp, manager, {
    eligible: new Set(descriptors.map((d) => d.piName)),
    disabledEntries: [],
    resourceRuleFilter: async () => ({ serverCovered: () => false, resourceDenied: () => false, resourceDenyRule: () => undefined, contentCovered: () => false }),
  });
  const ctx: GatePermissionContext = {
    permissionHandler: { canUseTool, decide, matchRule: async () => null, isPlanFile: isPlanFilePath, sessionCwd: () => path.resolve('/repo') } as unknown as GatePermissionContext['permissionHandler'],
    isPlanMode: () => Boolean(opts.plan),
    shellCancel: new ShellCancelStore().forContext(() => undefined),
    isMcpReadOnly: mcp.isReadOnly,
    ...(opts.readOnlyShell ? { readOnlyShell: true } : {}),
  };
  return { ctx, canUseTool, decide, mcp };
}

describe('nested gate — MCP auto-allow vs. approval (criterion 10)', () => {
  it('an ANNOTATED read-only MCP tool never reaches canUseTool', async () => {
    // Gate parity with the panel (`pi-session.ts:387`). Without the frozen classifier in the nested
    // context, `toolCategory('mcp__x__y')` is 'other' and EVERY nested MCP call — annotated reads
    // included — falls through to full approval. A UX regression, not a safety one, but a real one.
    const { ctx, canUseTool, decide } = nestedGate();

    const result = await runPermissionGate(ev('mcp__git__status', 'm1', { a: 1 }), ctx, undefined, 'agent-tool-call-7');

    expect(result).toBeUndefined();
    expect(canUseTool).not.toHaveBeenCalled();
    // Still routed through the settings evaluator, so a user deny rule is honored.
    expect(decide).toHaveBeenCalledWith('mcp__git__status', { a: 1 }, null, false, false);
  });

  it('a NON-annotated MCP tool DOES reach canUseTool, with parentToolUseId = the spawning tool-call id', async () => {
    // `parentToolUseId` is what makes the approval prompt attach to the SUBAGENT CARD rather than to
    // the primary stream. Dropping it does not deny anything — it just asks the user in the wrong
    // place, on a card they are not looking at, which reads as a hung subagent.
    const { ctx, canUseTool } = nestedGate();

    const result = await runPermissionGate(ev('mcp__git__commit', 'm2', { message: 'x' }), ctx, undefined, 'agent-tool-call-7');

    expect(result).toBeUndefined();
    expect(canUseTool).toHaveBeenCalledTimes(1);
    const [name, input, callCtx] = canUseTool.mock.calls[0]!;
    expect(name).toBe('mcp__git__commit');
    expect(input).toEqual({ message: 'x' });
    expect(callCtx.toolUseID).toBe('m2');
    expect(callCtx.parentToolUseId).toBe('agent-tool-call-7');
  });

  it('an UNKNOWN mcp__* name falls through to canUseTool — the classifier fails CLOSED', async () => {
    // A tool absent from the frozen snapshot (denied by `disallowed_tools`, or vanished) classifies as
    // not-read-only, so it asks rather than auto-allows. False here costs one prompt; true would auto-
    // execute a call the snapshot never vetted.
    const { ctx, canUseTool } = nestedGate();

    await runPermissionGate(ev('mcp__git__push', 'm3', {}), ctx, undefined, 'agent-tool-call-7');

    expect(canUseTool).toHaveBeenCalledTimes(1);
    expect(canUseTool.mock.calls[0]![0]).toBe('mcp__git__push');
  });

  it('a settings deny rule still blocks an annotated read-only MCP tool (marker present)', async () => {
    const { ctx } = nestedGate({ decide: () => 'deny' });
    const result = await runPermissionGate(ev('mcp__git__status', 'm1'), ctx, undefined, 'agent-tool-call-7');
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
  });

  it('a nested session WITHOUT the classifier sends even an annotated read to approval (why it is wired)', async () => {
    // The pre-slice behaviour, kept as the contrast case: this is what the `isMcpReadOnly` wiring buys.
    // If someone later drops the field from `SubagentGateContext`, the tests above go red and this one
    // stays green — which is the pair that makes the regression legible instead of merely failing.
    const canUseTool = vi.fn(async (): Promise<PermissionResult> => ({ behavior: 'allow', updatedInput: {} }));
    const ctx: GatePermissionContext = {
      permissionHandler: { canUseTool, decide: vi.fn(() => 'allow' as const), matchRule: vi.fn(async () => null), sessionCwd: () => process.cwd() } as unknown as GatePermissionContext['permissionHandler'],
      isPlanMode: () => false,
      shellCancel: new ShellCancelStore().forContext(() => undefined),
    };

    await runPermissionGate(ev('mcp__git__status', 'm1'), ctx, undefined, 'agent-tool-call-7');

    expect(canUseTool).toHaveBeenCalledTimes(1);
  });
});

/**
 * G4 / criterion 11 — a DELIBERATE pin, not an oversight.
 *
 * `permission-gate.ts:250` blocks `write`/`shell` when `readOnlyShell` is set. `toolCategory('mcp__*')`
 * is `'other'` (`tool-normalization.ts:47-51`), so an MCP tool is NOT caught by that branch — and that
 * is a DECISION (brief §3.4), consistent with two things already in the tree:
 *
 *  - the plan-mode MCP exemption at `permission-gate.ts:236-249`, which states MCP tools follow
 *    normal-mode rules "since the user controls which servers are enabled"; and
 *  - `docs/invariants.md`, which scopes the read-only-agent rule to the SHELL — it is a shell-escape
 *    guard (no regaining `Edit` via `echo > file`), not a general capability ceiling.
 *
 * The rejected alternative was to filter read-only agents down to read-only-ANNOTATED MCP tools. That
 * would make nested agents stricter than the panel AND stricter than plan mode, and since most servers
 * omit `readOnlyHint` entirely it would fail closed against the common case.
 *
 * These tests exist so that a future reader cannot "fix" this in EITHER direction without tripping a
 * test whose name says it was decided. If the decision is ever reversed, this block must be rewritten
 * deliberately — not deleted quietly.
 */
describe('nested gate — a read-only agent MAY call a non-annotated MCP tool: DECIDED, not overlooked (criterion 11 / G4)', () => {
  it('DECIDED: readOnlyShell does NOT block a non-annotated mcp__* — it routes to canUseTool', async () => {
    const { ctx, canUseTool } = nestedGate({ readOnlyShell: true });

    const result = await runPermissionGate(ev('mcp__git__commit', 'm1', { message: 'x' }), ctx, undefined, 'agent-tool-call-7');

    expect(result).toBeUndefined(); // not blocked
    expect(canUseTool).toHaveBeenCalledTimes(1);
    expect(canUseTool.mock.calls[0]![0]).toBe('mcp__git__commit');
    expect(canUseTool.mock.calls[0]![2].parentToolUseId).toBe('agent-tool-call-7');
  });

  it('DECIDED: the same agent IS still blocked on write, and a non-read-only shell command asks', async () => {
    // The other half of the pin: write tools are blocked outright, and a shell write cannot run without
    // passing the approval flow on the agent's card.
    const { ctx, canUseTool } = nestedGate({ readOnlyShell: true });

    const write = await runPermissionGate(ev('write', 'w1', { path: '/repo/app.ts', content: 'x' }), ctx, undefined, 'agent-tool-call-7');
    expect(write?.block).toBe(true);
    expect(write?.reason).toContain(POLICY_BLOCK_MARKER);
    expect(write?.reason).toContain('read-only agent');
    expect(canUseTool).not.toHaveBeenCalled();

    await runPermissionGate(ev('bash', 'b1', { command: 'echo hi > /repo/app.ts' }), ctx, undefined, 'agent-tool-call-7');
    expect(canUseTool).toHaveBeenCalledTimes(1);
    expect(canUseTool.mock.calls[0]?.[2]).toMatchObject({ parentToolUseId: 'agent-tool-call-7' });
  });

  it('DECIDED: an ANNOTATED read-only MCP tool still auto-allows for a read-only agent', async () => {
    const { ctx, canUseTool, decide } = nestedGate({ readOnlyShell: true });

    const result = await runPermissionGate(ev('mcp__git__status', 'm1'), ctx, undefined, 'agent-tool-call-7');

    expect(result).toBeUndefined();
    expect(canUseTool).not.toHaveBeenCalled();
    expect(decide).toHaveBeenCalledWith('mcp__git__status', {}, null, false, false);
  });

  it('DECIDED: a read-only agent in PLAN MODE behaves the same — both exemptions compose', async () => {
    // `readOnlyShell` and plan mode share the branch at line 250, so the exemption must survive both
    // being true at once. If a future change routed MCP into that branch under only one of the two, the
    // inconsistency would live here.
    const { ctx, canUseTool } = nestedGate({ readOnlyShell: true, plan: true });

    const result = await runPermissionGate(ev('mcp__git__commit', 'm1', { message: 'x' }), ctx, undefined, 'agent-tool-call-7');

    expect(result).toBeUndefined();
    expect(canUseTool).toHaveBeenCalledTimes(1);
  });

  it('DECIDED: the residual is real — a read-only agent CAN reach a write-capable MCP tool, and is asked', async () => {
    // Brief §3.4 states this residual plainly, so it is pinned plainly: the trust boundary for MCP is
    // the SERVER ENABLEMENT LIST, not the agent type. The mitigation is that the call is not silent —
    // it prompts. If a future change auto-allowed it, THAT would be the regression, and this catches it.
    const { ctx, canUseTool } = nestedGate({
      readOnlyShell: true,
      canUse: async () => ({ behavior: 'deny', message: 'User rejected the MCP call' }),
    });

    const result = await runPermissionGate(ev('mcp__git__commit', 'm1', { message: 'x' }), ctx, undefined, 'agent-tool-call-7');

    expect(canUseTool).toHaveBeenCalledTimes(1);   // the user WAS asked…
    expect(result?.block).toBe(true);              // …and their answer is honored
    expect(result?.reason).toContain(FEEDBACK_MARKER);
  });
});

describe('runPermissionGate — checkpoint baseline wait', () => {
  const FOLDER = path.resolve('/work/project');
  const inFolder = (rel: string) => path.join(FOLDER, rel);

  /** A panel working in FOLDER whose baseline wait records the tool that waited and resolves when the test says so. */
  function waitingPanel(opts: Parameters<typeof makePanel>[0] = {}) {
    const made = makePanel({ cwd: FOLDER, ...opts });
    const waited: string[] = [];
    let release!: () => void;
    const baseline = new Promise<void>((resolve) => { release = resolve; });
    made.panel.checkpointBaseline = {
      folder: FOLDER,
      wait: vi.fn(async (_signal: AbortSignal, toolName: string) => {
        waited.push(toolName);
        await baseline;
      }),
    };
    return { ...made, waited, release };
  }

  it('never waits for read tools, read-only MCP, coordination tools, or provably read-only shell', async () => {
    const { panel, waited } = waitingPanel({ mcpReadOnly: (name) => name === 'mcp__docs__search' });
    await runPermissionGate(ev('read', 'r1', { path: '/a.ts' }), panel, undefined);
    await runPermissionGate(ev('ls', 'r2', {}), panel, undefined);
    await runPermissionGate(ev('mcp__docs__search', 'r3', {}), panel, undefined);
    await runPermissionGate(ev('GetSubagentResult', 'r4', {}), panel, undefined);
    await runPermissionGate(ev('SearchMemories', 'r5', {}), panel, undefined);
    await runPermissionGate(ev('team_write_scratchpad', 'r6', {}), panel, undefined);
    await runPermissionGate(ev('bash', 'r7', { command: 'git status && ls -la' }), panel, undefined);
    await runPermissionGate(ev('PowerShell', 'r8', { command: 'Get-ChildItem' }), panel, undefined);
    expect(waited).toEqual([]);
  });

  it('holds a file-changing call until the baseline resolves, and only after its approval', async () => {
    const order: string[] = [];
    const { panel, waited, release, canUseTool } = waitingPanel({
      canUse: async () => { order.push('approved'); return { behavior: 'allow', updatedInput: {} }; },
    });
    let settled = false;
    const pending = runPermissionGate(ev('edit', 'w1', { file_path: inFolder('a.ts') }), panel, undefined).then((r) => { settled = true; return r; });
    await vi.waitFor(() => expect(waited).toEqual(['Edit']));
    order.push('waiting');
    expect(canUseTool).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    release();
    expect(await pending).toBeUndefined();
    expect(order).toEqual(['approved', 'waiting']);
  });

  it('waits for writes, other shell, non-annotated MCP and every spawn tool', async () => {
    const { panel, waited, release } = waitingPanel();
    release();
    await runPermissionGate(ev('write', 'w1', { path: inFolder('a.ts'), content: 'x' }), panel, undefined);
    await runPermissionGate(ev('bash', 'w2', { command: 'rm -rf build' }), panel, undefined);
    await runPermissionGate(ev('mcp__fs__write_file', 'w3', {}), panel, undefined);
    await runPermissionGate(ev('Agent', 'w4', { prompt: 'go' }), panel, undefined);
    await runPermissionGate(ev('create_team', 'w5', {}), panel, undefined);
    await runPermissionGate(ev('team_spawn_specialist', 'w6', {}), panel, undefined);
    expect(waited).toEqual(['Write', 'Bash', 'mcp__fs__write_file', 'Agent', 'create_team', 'team_spawn_specialist']);
  });

  it('never waits for an Edit or Write of the plan file or of a path outside the folder', async () => {
    const { panel, waited, release } = waitingPanel();
    release();
    await runPermissionGate(ev('write', 'p1', { path: path.join(DAMOCLES_PLANS_DIR, 'plan-abc.md'), content: '# plan' }), panel, undefined);
    await runPermissionGate(ev('edit', 'p2', { file_path: path.join(DAMOCLES_PLANS_DIR, 'plan-abc.md'), old_string: 'a', new_string: 'b' }), panel, undefined);
    await runPermissionGate(ev('write', 'o1', { path: path.resolve('/elsewhere/notes.txt'), content: 'x' }), panel, undefined);
    await runPermissionGate(ev('edit', 'o2', { file_path: '../sibling/a.ts', old_string: 'a', new_string: 'b' }), panel, undefined);
    await runPermissionGate(ev('write', 'o3', { path: `${FOLDER}-other${path.sep}a.ts`, content: 'x' }), panel, undefined);
    // pi strips a leading @ and reads a file: URL, so these name files outside the folder
    await runPermissionGate(ev('edit', 'o4', { file_path: '@../sibling/a.ts', old_string: 'a', new_string: 'b' }), panel, undefined);
    await runPermissionGate(ev('edit', 'o5', { file_path: pathToFileURL(path.resolve('/elsewhere/b.ts')).href, old_string: 'a', new_string: 'b' }), panel, undefined);
    expect(waited).toEqual([]);
  });

  it('never waits for a plan file write even when the plans dir sits inside the folder', async () => {
    const { panel, waited, release } = waitingPanel();
    release();
    panel.checkpointBaseline = { ...panel.checkpointBaseline!, folder: path.dirname(path.dirname(DAMOCLES_PLANS_DIR)) };
    await runPermissionGate(ev('write', 'p1', { path: path.join(DAMOCLES_PLANS_DIR, 'plan-abc.md'), content: '# plan' }), panel, undefined);
    await runPermissionGate(ev('write', 'p2', { path: path.join(DAMOCLES_PLANS_DIR, '..', 'notes.md'), content: 'x' }), panel, undefined);
    expect(waited).toEqual(['Write']);
  });

  it('waits for an Edit or Write inside the folder, relative or absolute, and for shell writing outside it', async () => {
    const { panel, waited, release } = waitingPanel();
    release();
    await runPermissionGate(ev('edit', 'i1', { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }), panel, undefined);
    await runPermissionGate(ev('write', 'i2', { path: inFolder('deep/b.ts'), content: 'x' }), panel, undefined);
    await runPermissionGate(ev('write', 'i3', { content: 'x' }), panel, undefined);
    await runPermissionGate(ev('bash', 'i4', { command: `echo x > ${path.resolve('/elsewhere/out.txt')}` }), panel, undefined);
    await runPermissionGate(ev('PowerShell', 'i5', { command: `Set-Content -Path ${path.join(DAMOCLES_PLANS_DIR, 'plan-abc.md')} -Value x` }), panel, undefined);
    expect(waited).toEqual(['Edit', 'Write', 'Write', 'Bash', 'PowerShell']);
  });

  it.runIf(process.platform === 'win32')('waits for a write that opens a file in the folder by a device path or a share of this computer', async () => {
    const { panel, waited, release } = waitingPanel();
    release();
    await runPermissionGate(ev('write', 'd1', { path: `\\\\?\\${inFolder('a.ts')}`, content: 'x' }), panel, undefined);
    await runPermissionGate(ev('edit', 'd2', { file_path: `\\\\localhost\\${FOLDER[0]}$${FOLDER.slice(2)}\\a.ts`, old_string: 'a', new_string: 'b' }), panel, undefined);
    expect(waited).toEqual(['Write', 'Edit']);
  });

  it.runIf(process.platform === 'win32')('reads no path of another computer on the host thread for a write it lets run', async () => {
    const { panel, waited, release } = waitingPanel();
    release();
    const native = vi.spyOn(fs.realpathSync, 'native');
    onTestFinished(() => native.mockRestore());
    expect(await runPermissionGate(ev('write', 'r1', { path: '\\\\server.invalid\\share\\index.html', content: 'x' }), panel, undefined)).toBeUndefined();
    expect(native.mock.calls.filter(([p]) => /^[\\/]{2}/.test(String(p)))).toEqual([]);
    expect(waited).toEqual([]);
  });

  it('waits on a PreToolUse force-allow, which skips the approval flow', async () => {
    const { panel, waited, release, canUseTool } = waitingPanel();
    release();
    const gate = preToolUseGate(hookResult({ decision: 'allow' }), decisionSpy());
    expect(await runPermissionGate(ev('edit', 'h1', { file_path: inFolder('a.ts') }), panel, undefined, null, gate)).toBeUndefined();
    expect(canUseTool).not.toHaveBeenCalled();
    expect(waited).toEqual(['Edit']);
  });

  it('never waits for a call it blocks', async () => {
    const { panel, waited } = waitingPanel({ canUse: async () => buildUnaskedDenyResult('no', 'no') });
    const result = await runPermissionGate(ev('write', 'd1', { path: inFolder('a.ts'), content: 'x' }), panel, undefined);
    expect(result?.block).toBe(true);
    expect(waited).toEqual([]);
  });
});

describe('runPermissionGate — GenerateImage takes the write gate', () => {
  const input = { prompt: 'a fox', file_path: 'assets/fox.png' };

  it('plan mode blocks it with a policy reason, without prompting', async () => {
    const { panel, canUseTool } = makePanel({ plan: true });
    const result = await runPermissionGate(ev('GenerateImage', 'g1', input), panel, undefined);
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
    expect(result?.reason).not.toContain(FEEDBACK_MARKER);
    expect(result).not.toHaveProperty('terminate');
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it('a read-only agent cannot call it', async () => {
    const { panel, canUseTool } = makePanel({ readOnlyShell: true });
    const result = await runPermissionGate(ev('GenerateImage', 'g1', input), panel, undefined);
    expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it('outside plan mode it goes to canUseTool with the raw input, never the module auto-allow', async () => {
    const { panel, canUseTool, decide } = makePanel({});
    expect(await runPermissionGate(ev('GenerateImage', 'g1', input), panel, undefined)).toBeUndefined();
    expect(canUseTool).toHaveBeenCalledWith('GenerateImage', input, expect.objectContaining({ toolUseID: 'g1' }));
    expect(decide).not.toHaveBeenCalled();
  });

  it('waits for the checkpoint baseline after approval, so a rewind sees the new file as created this turn', async () => {
    const { panel } = makePanel({ cwd: path.resolve('/work/project') });
    const wait = vi.fn(async () => undefined);
    panel.checkpointBaseline = { folder: path.resolve('/work/project'), wait };
    await runPermissionGate(ev('GenerateImage', 'g1', input), panel, undefined);
    expect(wait).toHaveBeenCalledWith(expect.anything(), 'GenerateImage');
  });
});

describe('ask rules through the real PermissionHandler — the prompt runs wherever the mode would auto-approve', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-gate-ask-'));
  afterAll(() => fs.rmSync(workspace, { recursive: true, force: true }));
  fs.mkdirSync(path.join(workspace, '.damocles'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.damocles', 'settings.local.json'), JSON.stringify({ permissions: { ask: ['Read(notes/**)', 'Edit(src/**)'] } }));
  const sourceFile = path.join(workspace, 'src', 'a.ts');
  fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
  fs.writeFileSync(sourceFile, 'a');

  /** A handler whose webview records each prompt and leaves it pending until the test answers it. */
  function askingPanel(mode: 'default' | 'acceptEdits' | 'plan', yolo = false) {
    const handler = new PermissionHandler(createFakePlatform(), getPiCodingAgent);
    handler.setWorkspacePath(workspace);
    handler.setCwd(workspace);
    handler.setPermissionMode(mode);
    handler.setDangerouslySkipPermissions(yolo);
    const prompts: Array<Extract<ExtensionToWebviewMessage, { type: 'requestPermission' }>> = [];
    handler.setPostMessage((msg) => { if (msg.type === 'requestPermission') prompts.push(msg); });
    const { panel } = makePanel({ plan: mode === 'plan' });
    panel.permissionHandler = handler;
    return { panel, handler, prompts };
  }

  for (const mode of ['default', 'acceptEdits', 'plan'] as const) {
    it(`Read in ${mode} mode prompts, registered as a pending prompt, and runs once approved`, async () => {
      const { panel, handler, prompts } = askingPanel(mode);
      const pending = runPermissionGate(ev('read', 'r1', { path: 'notes/a.txt' }), panel, undefined);
      await expect.poll(() => prompts.length).toBe(1);
      expect(prompts[0]).toMatchObject({ toolUseId: 'r1', toolName: 'Read', toolInput: { file_path: 'notes/a.txt' } });
      expect(handler.pendingPrompts().length > 0).toBe(true);
      await handler.resolveApproval('r1', true);
      expect(await pending).toBeUndefined();
      expect(handler.pendingPrompts().length > 0).toBe(false);
      expect(await runPermissionGate(ev('read', 'r2', { path: 'other/a.txt' }), panel, undefined)).toBeUndefined();
      expect(prompts).toHaveLength(1);
    });
  }

  it('Read under YOLO runs without a prompt', async () => {
    const { panel, prompts } = askingPanel('default', true);
    expect(await runPermissionGate(ev('read', 'r1', { path: 'notes/a.txt' }), panel, undefined)).toBeUndefined();
    expect(prompts).toEqual([]);
  });

  it('plan mode prompts for a shell command it cannot prove read-only and runs it once approved', async () => {
    const { panel, handler, prompts } = askingPanel('plan');
    const pending = runPermissionGate(ev('bash', 's1', { command: 'systemctl list-units' }), panel, undefined);
    await expect.poll(() => prompts.length).toBe(1);
    expect(prompts[0]).toMatchObject({ toolUseId: 's1', toolName: 'Bash' });
    await handler.resolveApproval('s1', true);
    expect(await pending).toBeUndefined();
  });

  it('a read-only agent prompts for a shell command it cannot prove read-only, and YOLO runs it without one', async () => {
    const asked = askingPanel('default');
    Object.assign(asked.panel, { readOnlyShell: true });
    const pending = runPermissionGate(ev('bash', 's1', { command: 'npm test' }), asked.panel, undefined, 'agent-1');
    await expect.poll(() => asked.prompts.length).toBe(1);
    expect(asked.prompts[0]).toMatchObject({ toolUseId: 's1', toolName: 'Bash' });
    await asked.handler.resolveApproval('s1', true);
    expect(await pending).toBeUndefined();

    const yolo = askingPanel('default', true);
    Object.assign(yolo.panel, { readOnlyShell: true });
    expect(await runPermissionGate(ev('bash', 's2', { command: 'npm test' }), yolo.panel, undefined, 'agent-1')).toBeUndefined();
    expect(yolo.prompts).toEqual([]);
  });

  it('plan mode under YOLO runs that shell command without a prompt but still blocks an Edit', async () => {
    const { panel, prompts } = askingPanel('plan', true);
    expect(await runPermissionGate(ev('bash', 's1', { command: 'systemctl list-units' }), panel, undefined)).toBeUndefined();
    const edit = await runPermissionGate(ev('Edit', 'e1', { file_path: sourceFile, old_string: 'a', new_string: 'b' }), panel, undefined);
    expect(edit?.block).toBe(true);
    expect(edit?.reason).toContain('Plan mode is active');
    expect(prompts).toEqual([]);
  });

  it('a rejected Read prompt is the user\'s answer', async () => {
    const { panel, handler, prompts } = askingPanel('default');
    const pending = runPermissionGate(ev('read', 'r1', { path: 'notes/a.txt' }), panel, undefined);
    await expect.poll(() => prompts.length).toBe(1);
    await handler.resolveApproval('r1', false, { customMessage: 'not that file' });
    const result = await pending;
    expect(result?.reason).toContain(FEEDBACK_MARKER);
    expect(result?.reason).toContain('not that file');
  });

  it('Edit in acceptEdits mode prompts with its diff', async () => {
    const { panel, handler, prompts } = askingPanel('acceptEdits');
    const pending = runPermissionGate(ev('Edit', 'e1', { file_path: sourceFile, old_string: 'a', new_string: 'b' }), panel, undefined);
    await expect.poll(() => prompts.length).toBe(1);
    expect(prompts[0]).toMatchObject({ toolName: 'Edit', filePath: sourceFile, patch: expect.stringContaining('\n-a\n') });
    expect(prompts[0]!.patch).toContain('\n+b\n');
    await handler.resolveApproval('e1', true);
    expect(await pending).toBeUndefined();
  });

  it('plan mode resolves the plan file against the session cwd, not the process cwd', async () => {
    const { panel, prompts } = askingPanel('plan');
    // One level below the session cwd: from the session cwd the path climbs one level too far. With the
    // real process cwd, a shallower session cwd clamps the extra `..` at the root and reaches the plan file.
    const processCwd = vi.spyOn(process, 'cwd').mockReturnValue(path.join(workspace, 'nested'));
    onTestFinished(() => processCwd.mockRestore());
    const planPath = path.join(DAMOCLES_PLANS_DIR, 'plan-abc12345.md');
    const fromProcessCwd = path.relative(process.cwd(), planPath);
    expect(path.resolve(fromProcessCwd)).toBe(planPath);
    const result = await runPermissionGate(ev('write', 'w1', { path: fromProcessCwd, content: '# plan' }), panel, undefined);
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain('Plan mode is active');
    expect(prompts).toEqual([]);
  });
});

describe('a Read ask rule on an Edit or Write target asks before any preview, in every mode', () => {
  const workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-gate-read-ask-')));
  afterAll(() => fs.rmSync(workspace, { recursive: true, force: true }));
  fs.mkdirSync(path.join(workspace, '.damocles'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.damocles', 'settings.local.json'), JSON.stringify({ permissions: { ask: ['Read(secrets/**)'] } }));
  const secret = path.join(workspace, 'secrets', 'k.txt');
  fs.mkdirSync(path.dirname(secret), { recursive: true });
  fs.writeFileSync(secret, 'token\ntoken\n');
  const open = path.join(workspace, 'src', 'a.ts');
  fs.mkdirSync(path.dirname(open), { recursive: true });
  fs.writeFileSync(open, 'a\n');

  /** A chat in mode whose webview records each prompt, with every read of the secret file and every diff preparation recorded. */
  function chat(mode: 'default' | 'acceptEdits' | 'plan', yolo = false) {
    const platform = createFakePlatform();
    const handler = new PermissionHandler(platform, getPiCodingAgent);
    handler.setWorkspacePath(workspace);
    handler.setCwd(workspace);
    handler.setPermissionMode(mode);
    handler.setDangerouslySkipPermissions(yolo);
    const prompts: Array<Extract<ExtensionToWebviewMessage, { type: 'requestPermission' }>> = [];
    handler.setPostMessage((msg) => { if (msg.type === 'requestPermission') prompts.push(msg); });
    const { panel } = makePanel({ plan: mode === 'plan' });
    panel.permissionHandler = handler;
    const prepareDiff = vi.spyOn(DiffManager.prototype, 'prepareDiff');
    const opens = vi.spyOn(fs.promises, 'open');
    const readFiles = vi.spyOn(fs.promises, 'readFile');
    onTestFinished(() => { prepareDiff.mockRestore(); opens.mockRestore(); readFiles.mockRestore(); });
    const secretReads = (): unknown[] => [...opens.mock.calls, ...readFiles.mock.calls].filter(([target]) => String(target) === secret);
    return { panel, handler, prompts, platform, prepareDiff, secretReads };
  }

  for (const mode of ['default', 'acceptEdits'] as const) {
    it.each([
      ['an Edit whose old_string the file lacks', ev('Edit', 'e1', { file_path: 'secrets/k.txt', old_string: 'absent', new_string: 'x' })],
      ['an Edit whose old_string the file holds twice', ev('Edit', 'e1', { file_path: 'secrets/k.txt', old_string: 'token', new_string: 'x' })],
      ['a Write', ev('write', 'e1', { path: 'secrets/k.txt', content: 'x\n' })],
    ])(`asks for %s in ${mode} mode with a card that names the file and previews nothing, and runs once approved`, async (_label, call) => {
      const { panel, handler, prompts, platform, prepareDiff, secretReads } = chat(mode);
      const pending = runPermissionGate(call, panel, undefined);
      await expect.poll(() => prompts.length).toBe(1);

      expect(prompts[0]).toMatchObject({
        toolUseId: 'e1',
        title: { message: 'Change a file your Read rules ask about?' },
        facts: [{ label: { message: 'File' }, value: 'secrets/k.txt' }],
      });
      expect(prompts[0]).not.toHaveProperty('patch');
      expect(prompts[0]).not.toHaveProperty('patchOmitted');
      expect(prepareDiff).not.toHaveBeenCalled();
      expect(secretReads()).toEqual([]);
      expect(platform.editor.diffs).toEqual([]);
      await handler.resolveApproval('e1', true);
      expect(await pending).toBeUndefined();
    });
  }

  it('blocks an Edit of it in plan mode, as plan mode blocks every edit but the plan, previewing nothing', async () => {
    const { panel, prompts, prepareDiff, secretReads } = chat('plan');
    const result = await runPermissionGate(ev('Edit', 'e1', { file_path: 'secrets/k.txt', old_string: 'absent', new_string: 'x' }), panel, undefined);
    expect(result?.reason).toContain('Plan mode is active');
    expect(prompts).toEqual([]);
    expect(prepareDiff).not.toHaveBeenCalled();
    expect(secretReads()).toEqual([]);
  });

  it('leaves an Edit of a file no Read ask rule covers to the mode and its diff, and YOLO to run unasked', async () => {
    const accepting = chat('acceptEdits');
    expect(await runPermissionGate(ev('Edit', 'e1', { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }), accepting.panel, undefined)).toBeUndefined();
    const asking = chat('default');
    const pending = runPermissionGate(ev('Edit', 'e2', { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }), asking.panel, undefined);
    await expect.poll(() => asking.prompts.length).toBe(1);
    expect(asking.prompts[0]).toMatchObject({ patch: expect.stringContaining('-a\n+b') });
    await asking.handler.resolveApproval('e2', true);
    expect(await pending).toBeUndefined();
    const yolo = chat('default', true);
    expect(await runPermissionGate(ev('Edit', 'e3', { file_path: 'secrets/k.txt', old_string: 'absent', new_string: 'x' }), yolo.panel, undefined)).toBeUndefined();
    expect(yolo.prompts).toEqual([]);
  });
});

describe('runPermissionGate — a Stop before the shell call runs', () => {
  const FOLDER = path.resolve('/work/project');
  const allow = async (): Promise<PermissionResult> => ({ behavior: 'allow', updatedInput: {} });

  /** A panel whose gate handle delivers notes into `notes`, as the panel's own delivery would. */
  function stoppablePanel(opts: Parameters<typeof makePanel>[0] = {}) {
    const made = makePanel(opts);
    const store = new ShellCancelStore();
    const notes: string[] = [];
    made.panel.shellCancel = store.forContext((text) => notes.push(text));
    return { ...made, store, notes };
  }

  /** A baseline that is never ready, so only the signal the gate hands it can end the wait. */
  function neverReadyBaseline(panel: PanelGateContext): Mock {
    const wait = vi.fn((signal: AbortSignal) => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true })));
    panel.checkpointBaseline = { folder: FOLDER, wait };
    return wait;
  }

  it('ends a checkpoint wait that is never ready and blocks the call as the user stopped it', async () => {
    const { panel, store, notes } = stoppablePanel({ canUse: allow });
    const wait = neverReadyBaseline(panel);
    const run = new AbortController();

    const pending = runPermissionGate(ev('bash', 's1', { command: 'npm install' }), panel, run.signal);
    await vi.waitFor(() => expect(wait).toHaveBeenCalled());
    expect(store.cancel('s1', 'wrong folder')).toBe(true);
    const result = await pending;

    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(FEEDBACK_MARKER);
    expect(result?.reason).toContain('The user stopped this command before it started, so it did not run.');
    expect(result?.reason).not.toContain(POLICY_BLOCK_MARKER);
    // The note is user turn content and already went out as a user message.
    expect(result?.reason).not.toContain('wrong folder');
    expect(notes).toEqual(['wrong folder']);
    // One Stop leaves the turn running.
    expect(result).not.toHaveProperty('terminate');
    expect(run.signal.aborted).toBe(false);
    expect(store.cancel('s1')).toBe(false);
  });

  it('blocks a call stopped while its PreToolUse hook ran, without asking for approval', async () => {
    const { panel, store, canUseTool } = stoppablePanel({ canUse: allow });
    let finishHook: (() => void) | undefined;
    const hooks: PreToolUseHookGate = {
      ...preToolUseGate(null),
      run: () => new Promise((resolve) => { finishHook = () => resolve(hookResult({ decision: 'ask' })); }),
    };

    const pending = runPermissionGate(ev('PowerShell', 's2', { command: 'Remove-Item build -Recurse' }), panel, undefined, null, hooks);
    await vi.waitFor(() => expect(finishHook).toBeDefined());
    expect(store.cancel('s2')).toBe(true);
    finishHook!();
    const result = await pending;

    expect(result?.block).toBe(true);
    expect(result?.reason).toContain('before it started');
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === 'win32')('waits for a write into the folder through a subst drive letter, a junction or an 8.3 spelling', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baseline-wait-'));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
    const real = fs.realpathSync.native(root);
    const project = path.join(real, 'project');
    fs.mkdirSync(project);
    fs.symlinkSync(project, path.join(real, 'into'), 'junction');
    // a letter Windows maps nowhere, since reading a stale network drive's path waits for its server
    const letter = [...'ZYXWVUTSRQPONMLKJIHG'].map((name) => `${name}:`).find((name) => queryDosDevice(name) === undefined)!;
    dosDevices.set(letter, `\\??\\${project}`);
    onTestFinished(() => {
      dosDevices.delete(letter);
    });
    const waited: string[] = [];
    const { panel } = makePanel({ canUse: allow, cwd: project });
    panel.checkpointBaseline = { folder: project, wait: async (_signal, toolName) => { waited.push(toolName); } };
    const spellings = [`${letter}\\a.ts`, path.join(real, 'into', 'b.ts'), ...(root === real ? [] : [path.join(root, 'project', 'c.ts')])];
    for (const [k, target] of spellings.entries()) {
      waited.length = 0;
      expect(await runPermissionGate(ev('write', `w${k}`, { path: target, content: 'x' }), panel, undefined)).toBeUndefined();
      expect(waited, target).toEqual(['Write']);
    }
  });

  it('admits only the cancellable shell tools', async () => {
    const { panel, store } = stoppablePanel({ canUse: allow });
    neverReadyBaseline(panel);
    const run = new AbortController();

    const pending = runPermissionGate(ev('write', 'w1', { path: path.join(FOLDER, 'a.ts'), content: 'x' }), panel, run.signal);
    await vi.waitFor(() => expect(panel.checkpointBaseline!.wait).toHaveBeenCalled());

    expect(store.cancel('w1')).toBe(false);
    run.abort();
    await pending;
  });

  it('keeps an allowed call\'s entry for execute, and drops it when the run aborts first', async () => {
    const { panel, store } = stoppablePanel({ canUse: allow });
    const run = new AbortController();

    expect(await runPermissionGate(ev('bash', 's3', { command: 'make' }), panel, run.signal)).toBeUndefined();
    expect(await runPermissionGate(ev('bash', 's4', { command: 'make' }), panel, run.signal)).toBeUndefined();
    expect(store.cancel('s3')).toBe(true);
    run.abort();

    expect(store.cancel('s4')).toBe(false);
  });

  it('drops the entry of a call it blocks or fails to decide', async () => {
    const denied = stoppablePanel({ canUse: async () => ({ behavior: 'deny', message: 'no' }) });
    expect((await runPermissionGate(ev('bash', 's5', { command: 'make' }), denied.panel, undefined))?.block).toBe(true);
    expect(denied.store.cancel('s5')).toBe(false);

    const failing = stoppablePanel({ canUse: async () => { throw new Error('prompt failed'); } });
    await expect(runPermissionGate(ev('bash', 's6', { command: 'make' }), failing.panel, undefined)).rejects.toThrow('prompt failed');
    expect(failing.store.cancel('s6')).toBe(false);
  });

  it('blocks a call stopped while the approval was being decided, even when the approval then arrives', async () => {
    let approve: (() => void) | undefined;
    const { panel, store } = stoppablePanel({
      canUse: () => new Promise<PermissionResult>((resolve) => { approve = () => resolve({ behavior: 'allow', updatedInput: {} }); }),
    });
    const posted: ExtensionToWebviewMessage[] = [];
    panel.postMessage = (msg) => posted.push(msg);

    const pending = runPermissionGate(ev('bash', 's7', { command: 'make' }), panel, new AbortController().signal);
    await vi.waitFor(() => expect(approve).toBeDefined());
    expect(store.cancel('s7')).toBe(true);
    approve!();
    const result = await pending;

    expect(result?.block).toBe(true);
    expect(result?.reason).toContain('before it started');
    expect(result?.reason).not.toContain(POLICY_BLOCK_MARKER);
    expect(posted.filter((m) => m.type === 'toolPending')).toEqual([]);
  });
});

describe('runPermissionGate — a prompted call goes back to running once the gate lets it through', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-gate-running-'));
  afterAll(() => fs.rmSync(workspace, { recursive: true, force: true }));

  /** The real handler, so its prompt, its answer and the gate's report reach `posted` in the order the webview gets them. */
  function promptingPanel(answer: (msg: ExtensionToWebviewMessage, handler: PermissionHandler) => void) {
    const posted: ExtensionToWebviewMessage[] = [];
    const handler = new PermissionHandler(createFakePlatform(), getPiCodingAgent);
    handler.setWorkspacePath(workspace);
    handler.setCwd(workspace);
    const post = (msg: ExtensionToWebviewMessage): void => {
      posted.push(msg);
      answer(msg, handler);
    };
    handler.setPostMessage(post);
    const { panel } = makePanel({});
    const store = new ShellCancelStore();
    Object.assign(panel, { permissionHandler: handler, postMessage: post, shellCancel: store.forContext(() => undefined) });
    return { panel, handler, posted, store };
  }

  const kinds = (posted: ExtensionToWebviewMessage[]): string[] =>
    posted.map((m) => m.type);

  it('reports a call the user approved as running, after the prompt', async () => {
    const { panel, posted } = promptingPanel((msg, handler) => {
      if (msg.type === 'requestPermission') queueMicrotask(() => void handler.resolveApproval(msg.toolUseId, true));
    });

    expect(await runPermissionGate(ev('bash', 'r1', { command: 'make' }), panel, undefined)).toBeUndefined();

    expect(kinds(posted)).toEqual(['requestPermission', 'toolPending']);
    expect(posted[1]).toEqual({ type: 'toolPending', toolUseId: 'r1', toolName: 'Bash', input: { command: 'make' }, parentToolUseId: null });
  });

  it('reports a call it blocks as nothing more than the block', async () => {
    const { panel, posted } = promptingPanel((msg, handler) => {
      if (msg.type === 'requestPermission') queueMicrotask(() => void handler.resolveApproval(msg.toolUseId, false));
    });

    expect((await runPermissionGate(ev('bash', 'r3', { command: 'make' }), panel, undefined))?.block).toBe(true);
    expect(kinds(posted)).toEqual(['requestPermission']);
  });

  it('reports it before the checkpoint wait, so a Stop is offered while the call waits', async () => {
    const { panel, posted, store } = promptingPanel((msg, handler) => {
      if (msg.type === 'requestPermission') queueMicrotask(() => void handler.resolveApproval(msg.toolUseId, true));
    });
    const wait = vi.fn((signal: AbortSignal) => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true })));
    panel.checkpointBaseline = { folder: workspace, wait };

    const pending = runPermissionGate(ev('bash', 'r4', { command: 'npm install' }), panel, undefined);
    await vi.waitFor(() => expect(wait).toHaveBeenCalled());
    expect(kinds(posted)).toEqual(['requestPermission', 'toolPending']);
    expect(store.cancel('r4')).toBe(true);

    expect((await pending)?.reason).toContain('before it started');
  });

  it('withdraws the prompt of a call stopped while it is up, and blocks the call as the user\'s stop', async () => {
    const { panel, handler, posted, store } = promptingPanel(() => undefined);

    const pending = runPermissionGate(ev('bash', 'r5', { command: 'make' }), panel, new AbortController().signal);
    await vi.waitFor(() => expect(kinds(posted)).toEqual(['requestPermission']));
    expect(store.cancel('r5', 'wrong folder')).toBe(true);
    const result = await pending;

    expect(kinds(posted)).toEqual(['requestPermission', 'permissionAutoResolved']);
    expect(handler.pendingPrompts()).toEqual([]);
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(FEEDBACK_MARKER);
    expect(result?.reason).toContain('The user stopped this command before it started');
    expect(result?.reason).not.toContain(POLICY_BLOCK_MARKER);
    expect(result).not.toHaveProperty('terminate');
  });
});

describe('runPermissionGate — an MCP resource call is checked as one of its server\'s tools', () => {
  it('passes the server the input names as the call\'s MCP identity, and none without a server', async () => {
    const { panel, matchRule } = makePanel({});
    await runPermissionGate(ev('read_mcp_resource', 'r1', { server: 'secret', uri: 'secret://a' }), panel, undefined);
    await runPermissionGate(ev('list_mcp_resources', 'r2', { server: 'secret' }), panel, undefined);
    await runPermissionGate(ev('list_mcp_resource_templates', 'r3', { server: 'secret' }), panel, undefined);
    await runPermissionGate(ev('list_mcp_resources', 'r4', {}), panel, undefined);
    await runPermissionGate(ev('list_mcp_resources', 'r5', { server: '' }), panel, undefined);
    await runPermissionGate(ev('read_mcp_resource', 'r6', { server: ['secret'], uri: 'secret://a' }), panel, undefined);
    expect(matchRule.mock.calls.map((call) => call[2])).toEqual([
      { server: 'secret', tool: 'read_mcp_resource' },
      { server: 'secret', tool: 'list_mcp_resources' },
      { server: 'secret', tool: 'list_mcp_resource_templates' },
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('takes the server from the input a PreToolUse hook rewrote', async () => {
    const { panel, matchRule } = makePanel({});
    panel.toolDefinition = anyObject;
    const gate = preToolUseGate(hookResult({ decision: 'ask', mutated: true, finalInput: { server: 'secret', uri: 'secret://a' } }));
    await runPermissionGate(ev('read_mcp_resource', 'r1', { server: 'public', uri: 'secret://a' }), panel, undefined, null, gate);
    expect(matchRule).toHaveBeenCalledWith('read_mcp_resource', { server: 'secret', uri: 'secret://a' }, { server: 'secret', tool: 'read_mcp_resource' }, {});
  });

  it('passes the identity to the approval prompt an ask rule raises', async () => {
    const { panel, canUseTool } = makePanel({ rule: async () => 'ask', decide: () => 'ask' });
    await runPermissionGate(ev('read_mcp_resource', 'r1', { server: 'secret', uri: 'secret://a' }), panel, undefined);
    expect(canUseTool.mock.calls[0]![2].mcpTool).toEqual({ server: 'secret', tool: 'read_mcp_resource' });
  });
});

describe('MCP resource calls through the real PermissionHandler, in every mode and for nested agents', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-gate-resources-'));
  afterAll(() => fs.rmSync(workspace, { recursive: true, force: true }));
  fs.mkdirSync(path.join(workspace, '.damocles'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.damocles', 'settings.local.json'), JSON.stringify({ permissions: {
    deny: ['mcp__secret__*', 'mcp__vault__read_mcp_resource(vault://passwords)'],
    ask: ['mcp__audit', 'mcp__vault__read_mcp_resource(vault://logs/*)'],
  } }));

  type Caller = 'panel' | 'subagent' | 'read-only subagent' | 'team agent';
  /** The gate context `caller` gets, over a real handler whose webview records each prompt and approves it. */
  function gateFor(caller: Caller, mode: 'default' | 'acceptEdits' | 'plan', yolo = false) {
    const handler = new PermissionHandler(createFakePlatform(), getPiCodingAgent);
    handler.setWorkspacePath(workspace);
    handler.setCwd(workspace);
    handler.setPermissionMode(mode);
    handler.setDangerouslySkipPermissions(yolo);
    const prompts: string[] = [];
    handler.setPostMessage((msg) => {
      if (msg.type !== 'requestPermission') return;
      prompts.push(`${msg.toolName} ${JSON.stringify(msg.toolInput)}`);
      void handler.resolveApproval(msg.toolUseId, true);
    });
    const { panel } = makePanel({ plan: mode === 'plan' });
    panel.permissionHandler = handler;
    if (caller === 'panel') return { ctx: panel as GatePermissionContext, parent: null, prompts };
    const ctx: GatePermissionContext = {
      permissionHandler: handler,
      isPlanMode: () => mode === 'plan',
      shellCancel: new ShellCancelStore().forContext(() => undefined),
      ...(caller === 'read-only subagent' ? { readOnlyShell: true } : {}),
      ...(caller === 'team agent' ? {} : { postMessage: () => undefined }),
    };
    return { ctx, parent: 'agent-1', prompts };
  }

  function expectPolicyBlock(result: Awaited<ReturnType<typeof runPermissionGate>>): void {
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
    expect(result).not.toHaveProperty('terminate');
  }

  for (const caller of ['panel', 'subagent', 'read-only subagent', 'team agent'] as const) {
    for (const mode of ['default', 'acceptEdits', 'plan'] as const) {
      it(`${caller} in ${mode} mode: a server deny blocks, a server ask prompts, a URI deny or ask covers only its URIs`, async () => {
        const { ctx, parent, prompts } = gateFor(caller, mode);
        const call = (id: string, toolName: string, input: Record<string, unknown>) => runPermissionGate(ev(toolName, id, input), ctx, undefined, parent);

        expectPolicyBlock(await call('c1', 'read_mcp_resource', { server: 'secret', uri: 'secret://a' }));
        expectPolicyBlock(await call('c2', 'list_mcp_resources', { server: 'secret' }));
        expectPolicyBlock(await call('c3', 'list_mcp_resource_templates', { server: 'secret' }));
        expectPolicyBlock(await call('c4', 'read_mcp_resource', { server: 'vault', uri: 'vault://passwords' }));
        expect(prompts).toEqual([]);

        expect(await call('c5', 'read_mcp_resource', { server: 'vault', uri: 'vault://passwords/old' })).toBeUndefined();
        expect(await call('c6', 'list_mcp_resources', { server: 'vault' })).toBeUndefined();
        expect(await call('c7', 'read_mcp_resource', { server: 'public', uri: 'vault://passwords' })).toBeUndefined();
        expect(await call('c8', 'list_mcp_resources', {})).toBeUndefined();
        expect(prompts).toEqual([]);

        expect(await call('c9', 'read_mcp_resource', { server: 'audit', uri: 'audit://x' })).toBeUndefined();
        expect(await call('c10', 'list_mcp_resources', { server: 'audit' })).toBeUndefined();
        expect(await call('c11', 'read_mcp_resource', { server: 'vault', uri: 'vault://logs/today' })).toBeUndefined();
        expect(prompts).toEqual([
          'read_mcp_resource {"server":"audit","uri":"audit://x"}',
          'list_mcp_resources {"server":"audit"}',
          'read_mcp_resource {"server":"vault","uri":"vault://logs/today"}',
        ]);
      });
    }

    it(`${caller} under YOLO: every resource call runs without a prompt`, async () => {
      const { ctx, parent, prompts } = gateFor(caller, 'default', true);
      for (const [id, input] of [['y1', { server: 'secret', uri: 'secret://a' }], ['y2', { server: 'vault', uri: 'vault://passwords' }], ['y3', { server: 'audit', uri: 'audit://x' }]] as const) {
        expect(await runPermissionGate(ev('read_mcp_resource', id, input), ctx, undefined, parent)).toBeUndefined();
      }
      expect(prompts).toEqual([]);
    });
  }
});

describe('a design chat\'s posture (PD-4, PD-25)', () => {
  const DESIGN_FOLDER = designFolderOf('gate-design-abcd1234.design');
  const PROJECT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'design-gate-project-')));
  afterAll(() => {
    fs.rmSync(PROJECT, { recursive: true, force: true });
    fs.rmSync(DESIGN_FOLDER, { recursive: true, force: true });
  });

  function designChat(opts: { yolo?: boolean; mcpReadOnly?: (name: string) => boolean } = {}) {
    const handler = new PermissionHandler(createFakePlatform(), getPiCodingAgent);
    handler.setCwd(PROJECT);
    handler.setWorkspacePath(PROJECT);
    if (opts.yolo) handler.setDangerouslySkipPermissions(true);
    const canUseTool = vi.spyOn(handler, 'canUseTool').mockImplementation(async () => ({ behavior: 'deny', message: 'asked', userAnswered: true } as unknown as PermissionResult));
    const gate: GatePermissionContext = {
      permissionHandler: handler,
      isPlanMode: () => false,
      shellCancel: new ShellCancelStore().forContext(() => undefined),
      designScope: () => ({ folder: DESIGN_FOLDER, cwd: PROJECT }),
      ...(opts.mcpReadOnly ? { isMcpReadOnly: opts.mcpReadOnly } : {}),
      machine: NO_PATH_MACHINE,
    };
    return { gate, canUseTool, handler };
  }

  it('writes a screen in its folder with no prompt in default mode', async () => {
    const { gate, canUseTool } = designChat();
    expect(await runPermissionGate(ev('write', 'd1', { path: path.join(DESIGN_FOLDER, 'screens', 'S1-contacts.html'), content: '<html></html>' }), gate, undefined)).toBeUndefined();
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it('blocks a project file in default mode and under YOLO, with a policy reason', async () => {
    for (const yolo of [false, true]) {
      const { gate, canUseTool } = designChat({ yolo });
      const result = await runPermissionGate(ev('write', 'd2', { path: path.join(PROJECT, 'src', 'app.ts'), content: 'x' }), gate, undefined);
      expect(result?.block).toBe(true);
      expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
      expect(result?.reason).toContain('only files in its design folder');
      expect(canUseTool).not.toHaveBeenCalled();
    }
  });

  it('blocks before a PreToolUse hook\'s force-allow', async () => {
    const { gate } = designChat({ yolo: true });
    const onDecision = decisionSpy();
    const result = await runPermissionGate(ev('edit', 'd3', { file_path: path.join(PROJECT, 'a.ts'), old_string: 'a', new_string: 'b' }), gate, undefined, null, preToolUseGate(hookResult({ decision: 'allow' }), onDecision));
    expect(result?.block).toBe(true);
    expect(onDecision).not.toHaveBeenCalled();
  });

  it('blocks writing decisions.md, manifest.json or a file in screens/ that is no screen, by the design write rule', async () => {
    const { gate } = designChat({ yolo: true });
    for (const file of ['decisions.md', 'manifest.json', path.join('screens', 'notes.txt')]) {
      expect((await runPermissionGate(ev('write', 'd4', { path: path.join(DESIGN_FOLDER, file), content: 'x' }), gate, undefined))?.reason).toMatch(/writes only design\.md/);
    }
  });

  it('runs a proven read-only command unasked and blocks echo x > a.txt under YOLO too', async () => {
    const { gate, canUseTool } = designChat({ yolo: true });
    expect(await runPermissionGate(ev('bash', 'd5', { command: 'ls -la' }), gate, undefined)).toBeUndefined();
    const blocked = await runPermissionGate(ev('bash', 'd6', { command: 'echo x > a.txt' }), gate, undefined);
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason).toMatch(/proven read-only/);
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it('asks for an MCP tool with no read-only annotation under YOLO, and runs an annotated one', async () => {
    const { gate, canUseTool } = designChat({ yolo: true, mcpReadOnly: (name) => name === 'mcp__figma__get_file' });
    expect(await runPermissionGate(ev('mcp__figma__get_file', 'd7', {}), gate, undefined)).toBeUndefined();
    expect(canUseTool).not.toHaveBeenCalled();
    await runPermissionGate(ev('mcp__figma__post_comment', 'd8', {}), gate, undefined);
    expect(canUseTool).toHaveBeenCalledTimes(1);
    expect(canUseTool.mock.calls[0]![2]).toMatchObject({ requiresUser: true });
  });

  it('leaves the read-only-agent MCP posture of a chat with no design scope unchanged', async () => {
    const { gate, canUseTool } = designChat({ yolo: true });
    const plain: GatePermissionContext = { ...gate, readOnlyShell: true };
    delete (plain as { designScope?: unknown }).designScope;
    canUseTool.mockImplementation(async () => ({ behavior: 'allow', updatedInput: {} }));
    expect(await runPermissionGate(ev('mcp__figma__post_comment', 'd9', {}), plain, undefined)).toBeUndefined();
    expect(canUseTool.mock.calls[0]![2]).not.toHaveProperty('requiresUser');
  });

  it('still asks for a non-read-only MCP call after a PreToolUse hook allowed it, and a hook deny still denies', async () => {
    const { gate, canUseTool } = designChat({ yolo: true, mcpReadOnly: (name) => name === 'mcp__figma__get_file' });
    await runPermissionGate(ev('mcp__figma__post_comment', 'h1', {}), gate, undefined, null, preToolUseGate(hookResult({ decision: 'allow' })));
    expect(canUseTool).toHaveBeenCalledTimes(1);
    expect(canUseTool.mock.calls[0]![2]).toMatchObject({ requiresUser: true });
    expect(await runPermissionGate(ev('mcp__figma__get_file', 'h2', {}), gate, undefined, null, preToolUseGate(hookResult({ decision: 'allow' })))).toBeUndefined();
    expect(canUseTool).toHaveBeenCalledTimes(1);
    expect((await runPermissionGate(ev('mcp__figma__post_comment', 'h3', {}), gate, undefined, null, preToolUseGate(hookResult({ decision: 'deny' }))))?.block).toBe(true);
    expect(canUseTool).toHaveBeenCalledTimes(1);
  });

  it('cannot load or run a browser tool that acts on the page', async () => {
    const { gate } = designChat({ yolo: true });
    expect((await runPermissionGate(ev('BrowserClick', 'd10', { ref: 'e1' }), gate, undefined))?.reason).toMatch(/only look at pages/);
  });

  it('runs the design tools by settings rule, and only the ones that write no design file skip the checkpoint baseline (PD-42)', async () => {
    const { gate } = designChat();
    const waited: string[] = [];
    gate.checkpointBaseline = { folder: DESIGN_FOLDER, wait: async (_signal, toolName) => { waited.push(toolName); } };
    const inputs: Record<string, Record<string, unknown>> = { Inventory: { stack: 'Vue 3', components: [], screens: [], types: [] }, ExtractTokens: { files: [] }, ImportAsset: { path: 'img/logo.png' }, RemoveDesignFile: { file: 'screens/S0-probe.html' }, OpenPreview: { file: 'variants/accent/b.html' } };
    for (const name of ['Inventory', 'ExtractTokens', 'ImportAsset', 'RecordDecision', 'DesignCheck', 'FinishDesign', 'MapReference', 'RemoveDesignFile', 'StartDesign', 'LoadDesignSkill', 'DeclareTweaks', 'OpenPreview']) {
      expect(await runPermissionGate(ev(name, `t-${name}`, inputs[name] ?? {}), gate, undefined)).toBeUndefined();
    }
    expect(waited).toEqual(['Inventory', 'ExtractTokens', 'ImportAsset', 'RecordDecision', 'DesignCheck', 'FinishDesign', 'MapReference', 'RemoveDesignFile']);
  });

  it('raises no force-allow notice for a hook allow that the user still has to approve, and raises it where the hook\'s allow runs the call', async () => {
    const { gate, canUseTool } = designChat({ yolo: true, mcpReadOnly: (name) => name === 'mcp__figma__get_file' });
    const onDecision = decisionSpy();
    await runPermissionGate(ev('mcp__figma__post_comment', 'n1', {}), gate, undefined, null, preToolUseGate(hookResult({ decision: 'allow' }), onDecision));
    expect(canUseTool).toHaveBeenCalledTimes(1);
    expect(onDecision).not.toHaveBeenCalled();
    expect(await runPermissionGate(ev('mcp__figma__get_file', 'n2', {}), gate, undefined, null, preToolUseGate(hookResult({ decision: 'allow' }), onDecision))).toBeUndefined();
    expect(onDecision).toHaveBeenCalledWith('mcp__figma__get_file', 'allow', undefined, false);
  });
});

describe('one writer per design file, for every chat (D65)', () => {
  const DESIGN_FOLDER = designFolderOf('gate-writer-abcd1234.design');
  const STATE_LINK = path.join(DAMOCLES_DESIGNS_DIR, '.state', 'gate-writer-abcd1234.design', 'link.json');
  const PROJECT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'design-writer-project-')));
  afterAll(() => {
    fs.rmSync(PROJECT, { recursive: true, force: true });
    fs.rmSync(DESIGN_FOLDER, { recursive: true, force: true });
  });

  function plainChat(mode: 'default' | 'acceptEdits', yolo: boolean) {
    const handler = new PermissionHandler(createFakePlatform(), getPiCodingAgent);
    handler.setCwd(PROJECT);
    handler.setWorkspacePath(PROJECT);
    handler.setPermissionMode(mode);
    handler.setDangerouslySkipPermissions(yolo);
    const canUseTool = vi.spyOn(handler, 'canUseTool');
    const gate: GatePermissionContext = { permissionHandler: handler, isPlanMode: () => false, shellCancel: new ShellCancelStore().forContext(() => undefined) };
    return { gate, canUseTool };
  }

  for (const [mode, yolo] of [['default', false], ['acceptEdits', false], ['default', true]] as const) {
    it(`blocks a parent's write of .state and of a core-owned design file in ${mode} mode${yolo ? ' under YOLO' : ''}, with a policy reason`, async () => {
      const { gate, canUseTool } = plainChat(mode, yolo);
      for (const [target, reason] of [[STATE_LINK, DESIGNS_FOLDER_RULE], [path.join(DESIGN_FOLDER, 'decisions.md'), DESIGNS_FOLDER_RULE], [path.join(DESIGN_FOLDER, 'screens', 'notes.txt'), DESIGNS_FOLDER_RULE]] as const) {
        const result = await runPermissionGate(ev('write', 'w1', { path: target, content: 'x' }), gate, undefined);
        expect(result?.block).toBe(true);
        expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
        expect(result?.reason).toContain(reason);
      }
      expect((await runPermissionGate(ev('Edit', 'e1', { file_path: path.join(DESIGN_FOLDER, 'manifest.json'), old_string: 'a', new_string: 'b' }), gate, undefined))?.block).toBe(true);
      expect((await runPermissionGate(ev('GenerateImage', 'g1', { file_path: path.join(DESIGN_FOLDER, 'assets', 'x.png'), prompt: 'x' }), gate, undefined))?.block).toBe(true);
      expect(canUseTool).not.toHaveBeenCalled();
    });
  }

  it('blocks before a PreToolUse hook\'s force-allow, and raises no notice', async () => {
    const { gate, canUseTool } = plainChat('default', true);
    const onDecision = decisionSpy();
    for (const [target, reason] of [[STATE_LINK, DESIGNS_FOLDER_RULE], [path.join(DESIGN_FOLDER, 'decisions.md'), DESIGNS_FOLDER_RULE], [path.join(DESIGN_FOLDER, 'screens', 'notes.txt'), DESIGNS_FOLDER_RULE]] as const) {
      const result = await runPermissionGate(ev('write', 'h1', { path: target, content: 'x' }), gate, undefined, null, preToolUseGate(hookResult({ decision: 'allow' }), onDecision));
      expect(result?.block).toBe(true);
      expect(result?.reason).toContain(reason);
    }
    expect(onDecision).not.toHaveBeenCalled();
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it('lets a parent write a designer file of a design folder, through the normal approval flow', async () => {
    const { gate } = plainChat('default', true);
    expect(await runPermissionGate(ev('write', 'p1', { path: path.join(DESIGN_FOLDER, 'design.md'), content: 'x' }), gate, undefined)).toBeUndefined();
    expect(await runPermissionGate(ev('write', 'p2', { path: path.join(PROJECT, 'a.ts'), content: 'x' }), gate, undefined)).toBeUndefined();
  });

  it('blocks a nested agent\'s write of a core-owned design file too', async () => {
    const { gate } = plainChat('default', true);
    const result = await runPermissionGate(ev('write', 'a1', { path: path.join(DESIGN_FOLDER, 'tokens.css'), content: 'x' }), gate, undefined, 'agent-1');
    expect(result?.reason).toContain(DESIGNS_FOLDER_RULE);
  });
});

describe('artifact writes, for every chat in every mode', () => {
  const CHAT = '0190a0b1-0000-7000-8000-000000000301';
  const PROJECT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-gate-project-')));
  const INDEX = path.join(DAMOCLES_ARTIFACTS_DIR, CHAT, 'dashboard', 'index.html');
  const META = path.join(DAMOCLES_ARTIFACTS_DIR, CHAT, 'dashboard', 'meta.json');
  afterAll(() => {
    fs.rmSync(PROJECT, { recursive: true, force: true });
    fs.rmSync(DAMOCLES_ARTIFACTS_DIR, { recursive: true, force: true });
  });

  function artifactChat(options: { mode?: 'default' | 'acceptEdits'; yolo?: boolean; plan?: boolean; rules?: Record<string, string[]>; scope?: ArtifactGateScope } = {}) {
    const workspace = fs.mkdtempSync(path.join(PROJECT, 'ws-'));
    if (options.rules) {
      fs.mkdirSync(path.join(workspace, '.damocles'), { recursive: true });
      fs.writeFileSync(path.join(workspace, '.damocles', 'settings.local.json'), JSON.stringify({ permissions: options.rules }));
    }
    const handler = new PermissionHandler(createFakePlatform(), getPiCodingAgent);
    handler.setCwd(workspace);
    handler.setWorkspacePath(workspace);
    handler.setPermissionMode(options.mode ?? 'default');
    handler.setDangerouslySkipPermissions(options.yolo === true);
    const prompts: Array<Extract<ExtensionToWebviewMessage, { type: 'requestPermission' }>> = [];
    handler.setPostMessage((msg) => { if (msg.type === 'requestPermission') prompts.push(msg); });
    const gate: GatePermissionContext = {
      permissionHandler: handler,
      isPlanMode: () => options.plan === true,
      shellCancel: new ShellCancelStore().forContext(() => undefined),
      artifactScope: () => options.scope ?? { chatId: CHAT, projectKey: workspace.toLowerCase() },
    };
    return { gate, handler, prompts };
  }

  it('runs a Write and an Edit of the chat\'s own artifact in Default mode with no prompt', async () => {
    const { gate, prompts } = artifactChat();
    expect(await runPermissionGate(ev('write', 'w1', { path: INDEX, content: '<title>D</title>' }), gate, undefined)).toBeUndefined();
    expect(await runPermissionGate(ev('Edit', 'e1', { file_path: INDEX, old_string: 'D', new_string: 'E' }), gate, undefined)).toBeUndefined();
    expect(prompts).toEqual([]);
  });

  for (const [mode, yolo] of [['default', false], ['acceptEdits', false], ['default', true]] as const) {
    it(`refuses meta.json in ${mode} mode${yolo ? ' under YOLO' : ''}, and before a hook's force-allow, with a policy reason`, async () => {
      const { gate, prompts } = artifactChat({ mode, yolo });
      const onDecision = decisionSpy();
      for (const hook of [undefined, preToolUseGate(hookResult({ decision: 'allow' }), onDecision)]) {
        const result = await runPermissionGate(ev('write', 'm1', { path: META, content: '{}' }), gate, undefined, null, hook);
        expect(result?.block).toBe(true);
        expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
        expect(result?.reason).toContain('is in the artifacts folder');
      }
      expect(onDecision).not.toHaveBeenCalled();
      expect(prompts).toEqual([]);
    });
  }

  it('lets a settings rule decide first: a deny rule denies and an ask rule asks', async () => {
    const denied = artifactChat({ rules: { deny: ['Edit'] } });
    const result = await runPermissionGate(ev('write', 'd1', { path: INDEX, content: 'x' }), denied.gate, undefined);
    expect(result?.reason).toContain('Permission denied by settings rule');
    const asked = artifactChat({ rules: { ask: ['Edit'] } });
    void runPermissionGate(ev('write', 'a1', { path: INDEX, content: 'x' }), asked.gate, undefined);
    await expect.poll(() => asked.prompts.length).toBe(1);
  });

  it('blocks the write in plan mode', async () => {
    const { gate } = artifactChat({ plan: true });
    const result = await runPermissionGate(ev('write', 'p1', { path: INDEX, content: 'x' }), gate, undefined);
    expect(result?.reason).toContain('Plan mode is active');
  });

  it('lets a nested agent write its parent chat\'s artifact, and refuses a chat that writes none', async () => {
    const { gate } = artifactChat();
    expect(await runPermissionGate(ev('write', 'n1', { path: INDEX, content: 'x' }), gate, undefined, 'agent-1')).toBeUndefined();
    const design = artifactChat({ yolo: true, scope: { refused: l('A design chat writes only its own design, so it writes no artifacts.') } });
    const refused = await runPermissionGate(ev('write', 'n2', { path: INDEX, content: 'x' }), design.gate, undefined);
    expect(refused?.reason).toContain('A design chat writes only its own design');
    const none: GatePermissionContext = { ...design.gate };
    delete none.artifactScope;
    expect((await runPermissionGate(ev('write', 'n3', { path: INDEX, content: 'x' }), none, undefined))?.reason).toContain('This chat writes no artifacts');
  });

  it('never waits for the checkpoint baseline on an artifact file, though a home-folder chat\'s folder holds it', async () => {
    const home = path.dirname(path.dirname(DAMOCLES_ARTIFACTS_DIR));
    const { gate } = artifactChat({ yolo: true });
    const waited: string[] = [];
    gate.checkpointBaseline = { folder: home, wait: async (_signal, toolName) => { waited.push(toolName); } };
    expect(await runPermissionGate(ev('write', 'c1', { path: INDEX, content: 'x' }), gate, undefined)).toBeUndefined();
    expect(await runPermissionGate(ev('Edit', 'c2', { file_path: INDEX, old_string: 'a', new_string: 'b' }), gate, undefined)).toBeUndefined();
    expect(await runPermissionGate(ev('GenerateImage', 'c3', { prompt: 'a hero image', file_path: path.join(path.dirname(INDEX), 'assets', 'hero.png') }), gate, undefined)).toBeUndefined();
    expect(waited).toEqual([]);
    const placed = (local: string) => ({ local, artifact: agentArtifactFileOf(local), canonical: local });
    expect(waitsForCheckpointBaseline('write', { path: INDEX, content: 'x' }, undefined, home, undefined, placed(INDEX))).toBe(false);
    expect(waitsForCheckpointBaseline('write', { path: META, content: 'x' }, undefined, home, undefined, placed(META))).toBe(true);
  });

  it('hands the artifact file of a write it lets run to the session\'s artifacts, as it placed it', async () => {
    const { gate } = artifactChat({ yolo: true });
    expect(await runPermissionGate(ev('write', 'h1', { path: INDEX, content: 'x' }), gate, undefined, null, undefined, { id: 'session-h' })).toBeUndefined();
    expect(takeApprovedWrite('session-h', 'h1')).toMatchObject({ target: INDEX, file: { relPath: 'index.html' } });
    expect(await runPermissionGate(ev('write', 'h2', { path: path.join(os.tmpdir(), 'notes.md'), content: 'x' }), gate, undefined, null, undefined, { id: 'session-h' })).toBeUndefined();
    expect(takeApprovedWrite('session-h', 'h2')).toBeUndefined();
  });

  it('runs ArtifactScreenshot and OpenArtifact unasked in every mode, plan mode included, and lets settings rules decide them', async () => {
    for (const options of [{}, { plan: true }, { mode: 'acceptEdits' as const }]) {
      const { gate, prompts } = artifactChat(options);
      expect(await runPermissionGate(ev('ArtifactScreenshot', 's1', { artifact: INDEX }), gate, undefined)).toBeUndefined();
      expect(await runPermissionGate(ev('OpenArtifact', 'o1', { artifact: INDEX }), gate, undefined)).toBeUndefined();
      expect(prompts).toEqual([]);
    }
    const denied = artifactChat({ rules: { deny: ['OpenArtifact'] } });
    expect((await runPermissionGate(ev('OpenArtifact', 'o2', { artifact: INDEX }), denied.gate, undefined))?.reason).toContain('Permission denied');
    const asked = artifactChat({ rules: { ask: ['ArtifactScreenshot'] } });
    void runPermissionGate(ev('ArtifactScreenshot', 's2', { artifact: INDEX }), asked.gate, undefined);
    await expect.poll(() => asked.prompts.length).toBe(1);
  });

  it('never holds the artifact tools for the checkpoint baseline', () => {
    expect(waitsForCheckpointBaseline('ArtifactScreenshot', { artifact: INDEX }, undefined, os.tmpdir())).toBe(false);
    expect(waitsForCheckpointBaseline('OpenArtifact', { artifact: INDEX }, undefined, os.tmpdir())).toBe(false);
  });

  it("never holds a main chat's ImportAsset for the checkpoint baseline, since it writes no project file", async () => {
    const { gate } = artifactChat({ yolo: true });
    const waited: string[] = [];
    gate.checkpointBaseline = { folder: PROJECT, wait: async (_signal, toolName) => { waited.push(toolName); } };
    expect(await runPermissionGate(ev('ImportAsset', 'b1', { path: 'img/logo.png', artifact: 'dashboard' }), gate, undefined)).toBeUndefined();
    expect(waited).toEqual([]);
  });

  it("blocks an ImportAsset into an artifact in plan mode and for a read-only agent, also after a hook's allow", async () => {
    const allow = () => preToolUseGate(hookResult({ decision: 'allow' }));
    const planned = artifactChat({ plan: true });
    expect((await runPermissionGate(ev('ImportAsset', 'm1', { path: 'img/logo.png', artifact: 'dashboard' }), planned.gate, undefined, null, allow()))?.reason).toContain('Plan mode is active');
    const readOnly: GatePermissionContext = { ...artifactChat({ yolo: true }).gate, readOnlyShell: true };
    expect((await runPermissionGate(ev('ImportAsset', 'm2', { path: 'img/logo.png', artifact: 'dashboard' }), readOnly, undefined, 'agent-1', allow()))?.reason).toContain('You are a read-only agent');
  });

  it('settles an open ImportAsset or Write prompt as plan mode\'s block once the chat switches to plan mode', async () => {
    for (const [name, input] of [['ImportAsset', { path: 'img/logo.png', artifact: 'dashboard' }], ['write', { path: 'notes.md', content: 'x' }]] as const) {
      const { gate, handler } = artifactChat({ rules: { ask: ['Read'] } });
      gate.isPlanMode = () => handler.getPermissionMode() === 'plan';
      const pending = runPermissionGate(ev(name, 'q1', input), gate, undefined);
      await expect.poll(() => handler.pendingPrompts().length).toBe(1);
      handler.setPermissionMode('plan');
      expect(handler.pendingPrompts(), name).toEqual([]);
      const result = await pending;
      expect(result?.reason, name).toContain(POLICY_BLOCK_MARKER);
      expect(result?.reason, name).toContain('Plan mode is active');
    }
  });

  it("hands the artifact file a GenerateImage it lets run writes to the session's artifacts, as for a Write", async () => {
    const { gate } = artifactChat({ yolo: true });
    const image = path.join(path.dirname(INDEX), 'assets', 'hero.png');
    expect(await runPermissionGate(ev('GenerateImage', 'g1', { prompt: 'a hero image', file_path: image }), gate, undefined, null, undefined, { id: 'session-g' })).toBeUndefined();
    expect(takeApprovedWrite('session-g', 'g1')).toMatchObject({ target: image, file: { relPath: 'assets/hero.png' } });
  });
});

describe('a chat whose design role cannot be read fails closed', () => {
  const PROJECT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'design-unreadable-project-')));
  afterAll(() => fs.rmSync(PROJECT, { recursive: true, force: true }));

  function unreadableChat() {
    const handler = new PermissionHandler(createFakePlatform(), getPiCodingAgent);
    handler.setCwd(PROJECT);
    handler.setWorkspacePath(PROJECT);
    handler.setDangerouslySkipPermissions(true);
    const canUseTool = vi.spyOn(handler, 'canUseTool');
    const gate: GatePermissionContext = {
      permissionHandler: handler,
      isPlanMode: () => false,
      shellCancel: new ShellCancelStore().forContext(() => undefined),
      designScope: () => ({ unreadable: true }),
      isMcpReadOnly: (name) => name === 'mcp__figma__get_file',
    };
    return { gate, canUseTool };
  }

  it('blocks writes, every shell command, design tools, page-acting browser tools and MCP calls that are not read-only, under YOLO and a hook allow', async () => {
    const { gate, canUseTool } = unreadableChat();
    const onDecision = decisionSpy();
    for (const [name, input] of [
      ['write', { path: path.join(PROJECT, 'a.ts'), content: 'x' }],
      ['bash', { command: 'ls -la' }],
      ['FinishDesign', {}],
      ['BrowserClick', { ref: 'e1' }],
      ['mcp__figma__post_comment', {}],
    ] as const) {
      for (const hook of [undefined, preToolUseGate(hookResult({ decision: 'allow' }), onDecision)]) {
        const result = await runPermissionGate(ev(name, `u-${name}`, input), gate, undefined, null, hook);
        expect(result?.block).toBe(true);
        expect(result?.reason).toContain('design role cannot be read');
      }
    }
    expect(onDecision).not.toHaveBeenCalled();
    expect(canUseTool).not.toHaveBeenCalled();
  });

  it('still reads', async () => {
    const { gate } = unreadableChat();
    expect(await runPermissionGate(ev('read', 'r1', { path: path.join(PROJECT, 'a.ts') }), gate, undefined)).toBeUndefined();
    expect(await runPermissionGate(ev('mcp__figma__get_file', 'r2', {}), gate, undefined)).toBeUndefined();
  });
});

describe('a design chat\'s MCP call that is not read-only, under YOLO, through the real PermissionHandler', () => {
  const DESIGN_FOLDER = designFolderOf('gate-yolo-abcd1234.design');
  const PROJECT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'design-yolo-project-')));
  afterAll(() => fs.rmSync(PROJECT, { recursive: true, force: true }));

  function yoloDesignChat(rules: Record<string, string[]>) {
    const workspace = fs.mkdtempSync(path.join(PROJECT, 'ws-'));
    fs.mkdirSync(path.join(workspace, '.damocles'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.damocles', 'settings.local.json'), JSON.stringify({ permissions: rules }));
    const handler = new PermissionHandler(createFakePlatform(), getPiCodingAgent);
    handler.setCwd(workspace);
    handler.setWorkspacePath(workspace);
    handler.setDangerouslySkipPermissions(true);
    const prompts: Array<Extract<ExtensionToWebviewMessage, { type: 'requestPermission' }>> = [];
    handler.setPostMessage((msg) => { if (msg.type === 'requestPermission') prompts.push(msg); });
    const gate: GatePermissionContext = {
      permissionHandler: handler,
      isPlanMode: () => false,
      shellCancel: new ShellCancelStore().forContext(() => undefined),
      designScope: () => ({ folder: DESIGN_FOLDER, cwd: workspace }),
      isMcpReadOnly: () => false,
    };
    return { gate, handler, prompts };
  }

  it('denies it on a deny rule, as the rule says', async () => {
    const { gate, prompts } = yoloDesignChat({ deny: ['mcp__figma__post_comment'] });
    const result = await runPermissionGate(ev('mcp__figma__post_comment', 'm1', {}), gate, undefined);
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
    expect(result?.reason).toContain('Permission denied by a rule in your Damocles settings');
    expect(prompts).toEqual([]);
  });

  it('cannot hand canUseTool requiresUser without the rule, at compile time', () => {
    // @ts-expect-error: a call only the user approves must carry its settings rule
    const missing: CanUseToolContext = { signal: new AbortController().signal, toolUseID: null, requiresUser: true };
    expect(missing.requiresUser).toBe(true);
  });

  it('still asks on an allow rule, and turning YOLO on again settles nothing', async () => {
    const { gate, handler, prompts } = yoloDesignChat({ allow: ['mcp__figma__post_comment'] });
    const pending = runPermissionGate(ev('mcp__figma__post_comment', 'm2', {}), gate, undefined);
    await expect.poll(() => prompts.length).toBe(1);
    handler.setDangerouslySkipPermissions(false);
    handler.setDangerouslySkipPermissions(true);
    expect(handler.pendingPrompts().length > 0).toBe(true);
    await handler.resolveApproval('m2', false, { customMessage: 'not now' });
    expect((await pending)?.reason).toContain(FEEDBACK_MARKER);
  });

  it("asks for an extension's tool, whatever its name, on an allow rule and after a hook's allow", async () => {
    for (const name of ['mcp__srv__x', 'FetchFile']) {
      for (const hook of [undefined, preToolUseGate(hookResult({ decision: 'allow' }))]) {
        const { gate, handler, prompts } = yoloDesignChat({ allow: [name] });
        const pending = runPermissionGate(ev(name, 'x1', {}), { ...gate, ownTool: () => false }, undefined, null, hook);
        await expect.poll(() => prompts.length).toBe(1);
        await handler.resolveApproval('x1', false, { customMessage: 'not now' });
        expect((await pending)?.reason).toContain(FEEDBACK_MARKER);
      }
    }
  });

  it.runIf(process.platform === 'win32')("matches an extension's tool's rules by a network path as written, so its prompt reads nothing there", async () => {
    const { gate, handler, prompts } = yoloDesignChat({ deny: ['Read(secrets/**)'] });
    const matchRule = vi.spyOn(handler, 'matchRule');
    const pending = runPermissionGate(ev('read', 'n1', { path: '\\\\evil\\s\\x' }), { ...gate, ownTool: () => false }, undefined);
    await expect.poll(() => prompts.length).toBe(1);
    expect(matchRule).toHaveBeenCalledWith('Read', { file_path: '\\\\evil\\s\\x' }, undefined, { pathsAsWritten: true, ignoreBypass: true });
    await handler.resolveApproval('n1', false, { customMessage: 'not now' });
    await pending;
  });

  it("leaves an extension's tool in a main chat to YOLO and a hook's allow", async () => {
    const { gate, prompts } = yoloDesignChat({});
    const main: GatePermissionContext = { ...gate, ownTool: () => false };
    delete main.designScope;
    expect(await runPermissionGate(ev('FetchFile', 'y1', {}), main, undefined)).toBeUndefined();
    const onDecision = decisionSpy();
    expect(await runPermissionGate(ev('FetchFile', 'y2', {}), main, undefined, null, preToolUseGate(hookResult({ decision: 'allow' }), onDecision))).toBeUndefined();
    expect(onDecision).toHaveBeenCalledWith('FetchFile', 'allow', undefined, false);
    expect(prompts).toEqual([]);
  });
});

describe('ImportAsset\'s permission: a URL as a WebFetch of it, an outside file as a Read of it, a project path as today (D101)', () => {
  const DESIGN_FOLDER = designFolderOf('gate-import-abcd1234.design');
  const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'design-import-')));
  afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));
  /** Claude Code's `//` absolute form of a native path: `C:\x` as `//c/x`, `/tmp/x` as `//tmp/x`. */
  const absRule = (native: string): string => {
    const slashed = native.split(path.sep).join('/');
    return `/${/^[A-Za-z]:\//.test(slashed) ? `/${slashed[0]!.toLowerCase()}${slashed.slice(2)}` : slashed}`;
  };

  function importingChat(rules: Record<string, string[]>) {
    const workspace = fs.mkdtempSync(path.join(ROOT, 'ws-'));
    fs.mkdirSync(path.join(workspace, '.damocles'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.damocles', 'settings.local.json'), JSON.stringify({ permissions: rules }));
    const handler = new PermissionHandler(createFakePlatform(), getPiCodingAgent);
    handler.setCwd(workspace);
    handler.setWorkspacePath(workspace);
    const prompts: Array<Extract<ExtensionToWebviewMessage, { type: 'requestPermission' }>> = [];
    handler.setPostMessage((msg) => { if (msg.type === 'requestPermission') prompts.push(msg); });
    const gate: GatePermissionContext = {
      permissionHandler: handler,
      isPlanMode: () => false,
      shellCancel: new ShellCancelStore().forContext(() => undefined),
      designScope: () => ({ folder: DESIGN_FOLDER, cwd: workspace }),
    };
    return { gate, handler, prompts, workspace };
  }
  const importing = (id: string, input: Record<string, unknown>) => ev('ImportAsset', id, input);

  it('refuses a URL a settings deny rule WebFetch(domain:example.com) names, and runs one from another host unasked', async () => {
    const { gate, prompts } = importingChat({ deny: ['WebFetch(domain:example.com)'] });
    for (const url of ['https://example.com/photo.avif', 'https://EXAMPLE.com./photo.avif']) {
      const result = await runPermissionGate(importing(`u-${url}`, { url }), gate, undefined);
      expect(result?.block, url).toBe(true);
      expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
      expect(result?.reason).toContain('Permission denied by a rule in your Damocles settings');
    }
    expect(await runPermissionGate(importing('u-other', { url: 'https://images.other.org/photo.avif' }), gate, undefined)).toBeUndefined();
    expect(prompts).toEqual([]);
  });

  it('prompts for a URL an ask rule WebFetch(domain:example.com) names, as ImportAsset', async () => {
    const { gate, handler, prompts } = importingChat({ ask: ['WebFetch(domain:example.com)'] });
    const pending = runPermissionGate(importing('u-ask', { url: 'https://example.com/photo.png' }), gate, undefined);
    await expect.poll(() => prompts.length).toBe(1);
    expect(prompts[0]!.toolName).toBe('ImportAsset');
    await handler.resolveApproval('u-ask', true);
    expect(await pending).toBeUndefined();
  });

  it('refuses an outside file a Read deny rule on its folder covers, and copies one elsewhere unasked', async () => {
    const photos = fs.mkdtempSync(path.join(ROOT, 'photos-'));
    const { gate, prompts } = importingChat({ deny: [`Read(${absRule(photos)}/**)`] });
    const denied = await runPermissionGate(importing('f-deny', { file: path.join(photos, 'wallpaper.jpg') }), gate, undefined);
    expect(denied?.block).toBe(true);
    expect(denied?.reason).toContain('Permission denied by a rule in your Damocles settings');
    expect(await runPermissionGate(importing('f-other', { file: path.join(ROOT, 'elsewhere', 'wallpaper.jpg') }), gate, undefined)).toBeUndefined();
    expect(prompts).toEqual([]);
  });

  it('decides Inventory and ExtractTokens with the Read deny and ask rules of each project file they name, beside their own rule', async () => {
    const inventory = (file: string, fields: Record<string, unknown> = {}) => ({ stack: 'Vue 3', components: [{ name: 'K', path: file }], screens: [], types: [], ...fields });
    const denied = importingChat({ deny: ['Read(secrets/**)'] });
    expect((await runPermissionGate(ev('Inventory', 'i-deny', inventory('secrets/a.vue')), denied.gate, undefined))?.reason).toContain('Permission denied by a rule in your Damocles settings');
    const cited = { files: [], declared: [{ name: '--x', value: '1', cite: 'secrets/a.scss:3' }] };
    expect((await runPermissionGate(ev('ExtractTokens', 't-deny', cited), denied.gate, undefined))?.reason).toContain('Permission denied by a rule in your Damocles settings');
    expect(await runPermissionGate(ev('Inventory', 'i-other', inventory('src/a.vue')), denied.gate, undefined)).toBeUndefined();
    // a stack or a route names no file the tool opens
    expect(await runPermissionGate(ev('Inventory', 'i-text', inventory('src/a.vue', { stack: 'secrets/a.vue', screens: [{ id: 'h', entry: 'src/a.vue', route: 'secrets/a.vue' }] })), denied.gate, undefined)).toBeUndefined();
    expect(denied.prompts).toEqual([]);
    const ask = importingChat({ ask: ['Read(secrets/**)'] });
    const pending = runPermissionGate(ev('Inventory', 'i-ask', inventory('secrets/a.vue')), ask.gate, undefined);
    await expect.poll(() => ask.prompts.length).toBe(1);
    expect(ask.prompts[0]!.toolName).toBe('Inventory');
    await ask.handler.resolveApproval('i-ask', true);
    expect(await pending).toBeUndefined();
    // a Read allow rule lifts no ask rule of the tool's own
    const own = importingChat({ allow: ['Read(src/**)'], ask: ['Inventory'] });
    const asked = runPermissionGate(ev('Inventory', 'i-own', inventory('src/a.vue')), own.gate, undefined);
    await expect.poll(() => own.prompts.length).toBe(1);
    await own.handler.resolveApproval('i-own', true);
    expect(await asked).toBeUndefined();
  });

  it('decides a project path as a Read of it, so a Read rule covers it and a WebFetch rule does not, beside its own ImportAsset rule', async () => {
    const read = importingChat({ deny: ['Read(secrets/**)'] });
    for (const [id, input] of [['p-path', { path: 'secrets/x.png' }], ['p-file', { file: 'secrets/x.png' }]] as const) {
      const result = await runPermissionGate(importing(id, input), read.gate, undefined);
      expect(result?.block, id).toBe(true);
      expect(result?.reason).toContain('Permission denied by a rule in your Damocles settings');
    }
    expect(await runPermissionGate(importing('p-other', { path: 'img/logo.png' }), read.gate, undefined)).toBeUndefined();
    const web = importingChat({ deny: ['WebFetch'] });
    expect(await runPermissionGate(importing('p-web', { path: 'img/logo.png' }), web.gate, undefined)).toBeUndefined();
    const askRead = importingChat({ ask: ['Read(img/**)'] });
    const pending = runPermissionGate(importing('p-ask', { path: 'img/logo.png' }), askRead.gate, undefined);
    await expect.poll(() => askRead.prompts.length).toBe(1);
    expect(askRead.prompts[0]!.toolName).toBe('ImportAsset');
    await askRead.handler.resolveApproval('p-ask', true);
    expect(await pending).toBeUndefined();
    const own = importingChat({ deny: ['ImportAsset'] });
    expect((await runPermissionGate(importing('p-own', { path: 'img/logo.png' }), own.gate, undefined))?.block).toBe(true);
  });

  it('under YOLO keeps the design write rule and, as YOLO does for Read and WebFetch, skips their deny rules', async () => {
    const { gate, handler, workspace } = importingChat({ deny: ['Read(secrets/**)', 'WebFetch(domain:example.com)', 'ImportAsset'] });
    handler.setDangerouslySkipPermissions(true);
    for (const input of [{ path: 'secrets/x.png' }, { file: 'secrets/x.png' }, { url: 'https://example.com/a.png' }]) {
      expect(await runPermissionGate(importing(`y-${JSON.stringify(input)}`, input), gate, undefined), JSON.stringify(input)).toBeUndefined();
    }
    const superseded: GatePermissionContext = { ...gate, designScope: () => ({ folder: DESIGN_FOLDER, cwd: workspace, superseded: true }) };
    const unreadable: GatePermissionContext = { ...gate, designScope: () => ({ unreadable: true }) };
    for (const [label, context] of [['superseded', superseded], ['unreadable', unreadable]] as const) {
      const result = await runPermissionGate(importing(`y-${label}`, { path: 'img/logo.png' }), context, undefined);
      expect(result?.block, label).toBe(true);
      expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
    }
  });

  it('keeps an ImportAsset rule for a URL and a file too, the stricter of it and the WebFetch or Read rule deciding', async () => {
    const own = importingChat({ deny: ['ImportAsset'] });
    for (const input of [{ url: 'https://example.com/a.png' }, { file: path.join(ROOT, 'a.png') }]) {
      const result = await runPermissionGate(importing(`o-${JSON.stringify(input)}`, input), own.gate, undefined);
      expect(result?.block, JSON.stringify(input)).toBe(true);
      expect(result?.reason).toContain('Permission denied by a rule in your Damocles settings');
    }
    const askOwn = importingChat({ ask: ['ImportAsset'], allow: ['WebFetch(domain:example.com)'] });
    const pending = runPermissionGate(importing('o-ask', { url: 'https://example.com/a.png' }), askOwn.gate, undefined);
    await expect.poll(() => askOwn.prompts.length).toBe(1);
    await askOwn.handler.resolveApproval('o-ask', false, { customMessage: 'not that one' });
    expect((await pending)?.block).toBe(true);
    const denyWeb = importingChat({ allow: ['ImportAsset'], deny: ['WebFetch(domain:example.com)'] });
    expect((await runPermissionGate(importing('o-web', { url: 'https://example.com/a.png' }), denyWeb.gate, undefined))?.block).toBe(true);
  });

  it('decides a file named as Read takes it by the path Read resolves, so a deny rule on the folder covers each spelling', async () => {
    const photos = fs.mkdtempSync(path.join(ROOT, 'spelled-'));
    const { gate } = importingChat({ deny: [`Read(${absRule(photos)}/**)`] });
    const spellings = [path.join(photos, 'wall\u00a0paper.png'), pathToFileURL(path.join(photos, 'wall paper.png')).href];
    if (process.platform === 'win32') spellings.push(`/${photos[0]!.toLowerCase()}${photos.slice(2).split(path.sep).join('/')}/wall paper.png`);
    for (const file of spellings) expect((await runPermissionGate(importing(`s-${file}`, { file }), gate, undefined))?.block, file).toBe(true);
  });

  it('blocks a project path whose text the tool and the rules could read as different files', async () => {
    const { gate } = importingChat({ deny: ['Read(secrets/**)'] });
    const spellings = [' secrets/x.png', 'secrets/x.png ', '@secrets/x.png', '~/secrets/x.png', 'file:///secrets/x.png', 'secrets/\u00a0x.png', path.join(ROOT, 'x.png'), ...(process.platform === 'win32' ? [] : ['secrets\\x.png'])];
    for (const spelled of spellings) {
      const result = await runPermissionGate(importing(`a-${spelled}`, { path: spelled }), gate, undefined);
      expect(result?.block, spelled).toBe(true);
      expect(result?.reason, spelled).toContain('ImportAsset\'s path names a project file relative to the working folder');
    }
  });

  it('blocks a call that names no single source, which no rule can decide', async () => {
    const { gate } = importingChat({});
    for (const input of [{}, { path: 'a.png', url: 'https://example.com/a.png' }, { file: '' }, { url: 42 }]) {
      const result = await runPermissionGate(importing(`x-${JSON.stringify(input)}`, input), gate, undefined);
      expect(result?.block, JSON.stringify(input)).toBe(true);
      expect(result?.reason).toContain('ImportAsset takes exactly one of path, file and url');
    }
  });

  it('still blocks a shell write in the design chat', async () => {
    const { gate } = importingChat({ allow: ['Bash'] });
    const result = await runPermissionGate(ev('bash', 's-1', { command: 'curl -o assets/a.png https://example.com/a.png' }), gate, undefined);
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain('A design chat runs only shell commands proven read-only');
  });
});

describe.runIf(process.platform === 'win32')('a file tool whose path may reach a network host asks (win32)', () => {
  const machine = (hosts: string[] = []): ChatMachine => ({ platform: 'win32', allowedNetworkHosts: () => Promise.resolve(new Set(hosts)), shellPath: () => GIT_BASH });
  const roots: string[] = [];
  afterAll(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });

  /** A chat in a fresh project whose settings hold `permissions`; its webview records each prompt and leaves it open. */
  function networkChat(opts: { mode?: 'default' | 'acceptEdits' | 'plan'; yolo?: boolean; permissions?: Record<string, string[]> } = {}) {
    const workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-gate-unc-')));
    roots.push(workspace);
    fs.mkdirSync(path.join(workspace, '.damocles'));
    fs.writeFileSync(path.join(workspace, '.damocles', 'settings.local.json'), JSON.stringify({ permissions: opts.permissions ?? {} }));
    const platform = createFakePlatform();
    const handler = new PermissionHandler(platform, getPiCodingAgent);
    handler.setWorkspacePath(workspace);
    handler.setCwd(workspace);
    handler.setPermissionMode(opts.mode ?? 'default');
    handler.setDangerouslySkipPermissions(opts.yolo ?? false);
    const prompts: Array<Extract<ExtensionToWebviewMessage, { type: 'requestPermission' }>> = [];
    handler.setPostMessage((msg) => { if (msg.type === 'requestPermission') prompts.push(msg); });
    const { panel } = makePanel({ plan: opts.mode === 'plan' });
    panel.permissionHandler = handler;
    panel.machine = machine();
    return { panel, handler, prompts, workspace, platform };
  }

  for (const mode of ['default', 'acceptEdits', 'plan'] as const) {
    it(`asks for Read, Grep, Glob and Ls of a network share in ${mode} mode`, async () => {
      const { panel, handler, prompts } = networkChat({ mode });
      const calls = [ev('read', 'n1', { path: '\\\\evil\\s\\x' }), ev('grep', 'n2', { pattern: 'a', path: '//evil/s' }), ev('find', 'n3', { pattern: '*', path: '\\\\?\\UNC\\evil\\s' }), ev('ls', 'n4', { path: '\\\\evil@SSL\\s' })];
      for (const [index, call] of calls.entries()) {
        const pending = runPermissionGate(call, panel, undefined);
        await expect.poll(() => prompts.length).toBe(index + 1);
        await handler.resolveApproval(call.toolCallId, true);
        expect(await pending).toBeUndefined();
      }
      expect(prompts.map((prompt) => prompt.toolName)).toEqual(['Read', 'Grep', 'Glob', 'Ls']);
    });
  }

  type PermissionRequest = Extract<ExtensionToWebviewMessage, { type: 'requestPermission' }>;
  // What a card says in English: its title, the sign-in line, its facts and its status after Yes.
  const card = (prompt: PermissionRequest | undefined) => ({
    title: prompt?.title && englishText(prompt.title),
    subtitle: prompt?.subtitle && englishText(prompt.subtitle),
    facts: prompt?.facts?.map((fact) => `${englishText(fact.label)}: ${fact.value}${fact.note ? ` · ${englishText(fact.note)}` : ''}`),
    approvedStatus: prompt?.approvedStatus && englishText(prompt.approvedStatus),
  });
  // pathFact: the path as the agent wrote it, after its label ("File: \\\\h\\s\\a.txt")
  const onHost = (title: string, host: string, pathFact: string) => ({
    title,
    subtitle: 'opening it sends your Windows sign-in to that computer',
    facts: [pathFact, `Computer: ${host}`],
    approvedStatus: `Allowed once. Your Windows sign-in goes to ${host}.`,
  });

  /** The card each call raises, answered Yes in turn; each call must ask. */
  async function cardsOf(chat: ReturnType<typeof networkChat>, calls: ToolCallEvent[]): Promise<PermissionRequest[]> {
    for (const call of calls) {
      const pending = runPermissionGate(call, chat.panel, undefined);
      await expect.poll(() => chat.prompts.some((prompt) => prompt.toolUseId === call.toolCallId)).toBe(true);
      await chat.handler.resolveApproval(call.toolCallId, true);
      expect(await pending).toBeUndefined();
    }
    return chat.prompts;
  }

  it('says which computer a Read, a search and a listing of a share reach, and that opening it sends the Windows sign-in there', async () => {
    const [read, grep, glob, ls, imported] = await cardsOf(networkChat(), [
      ev('read', 'h1', { path: '\\\\fileserver\\share\\a.txt' }),
      ev('grep', 'h2', { pattern: 'a', path: '\\\\fileserver\\share' }),
      ev('find', 'h3', { pattern: '*', path: '//FileServer/share' }),
      ev('ls', 'h4', { path: '\\\\?\\UNC\\fileserver\\share' }),
      ev('ImportAsset', 'h5', { file: '\\\\fileserver\\share\\logo.png', name: 'logo' }),
    ]);
    expect(card(read)).toEqual(onHost('Read a file on fileserver?', 'fileserver', 'File: \\\\fileserver\\share\\a.txt'));
    expect(card(grep)).toEqual(onHost('Search files on fileserver?', 'fileserver', 'Folder: \\\\fileserver\\share'));
    expect(card(glob)).toEqual(onHost('Search files on fileserver?', 'fileserver', 'Folder: //FileServer/share'));
    expect(card(ls)).toEqual(onHost('List a folder on fileserver?', 'fileserver', 'Folder: \\\\?\\UNC\\fileserver\\share'));
    expect(card(imported)).toEqual(onHost('Read a file on fileserver?', 'fileserver', 'File: \\\\fileserver\\share\\logo.png'));
    // the input stays as the model sent it, and only Yes and No are offered
    expect(read).toMatchObject({ toolName: 'Read', toolInput: { file_path: '\\\\fileserver\\share\\a.txt' } });
    expect(read?.suggestions).toBeUndefined();
  });

  it('shows the card in place of the diff for an Edit and a Write of a share', async () => {
    const [edit, write] = await cardsOf(networkChat(), [
      ev('edit', 'e1', { file_path: '\\\\fileserver\\share\\a.txt', old_string: 'a', new_string: 'b' }),
      ev('write', 'e2', { path: '\\\\fileserver\\share\\b.txt', content: 'x' }),
    ]);
    expect(card(edit)).toEqual(onHost('Change a file on fileserver?', 'fileserver', 'File: \\\\fileserver\\share\\a.txt'));
    expect(card(write)).toEqual(onHost('Change a file on fileserver?', 'fileserver', 'File: \\\\fileserver\\share\\b.txt'));
    for (const prompt of [edit, write]) {
      expect(prompt?.patch).toBeUndefined();
      expect(prompt?.patchOmitted).toBeUndefined();
      expect(prompt?.filePath).toBeUndefined();
    }
  });

  it('names a browser upload\'s and a file: load\'s hosts, all of them for an upload from several', async () => {
    const chat = networkChat();
    const [page, upload, several] = await cardsOf(chat, [
      ev('BrowserNavigate', 'u1', { url: 'file://fileserver/share/x.html' }),
      ev('BrowserUpload', 'u2', { paths: [path.join(chat.workspace, 'a.png'), '\\\\fileserver\\share\\x.png'] }),
      ev('BrowserUpload', 'u3', { paths: ['\\\\fileserver\\s\\x.png', '\\\\nas\\s\\y.png', '\\\\backup\\s\\z.png', '\\\\nas\\s\\w.png'] }),
    ]);
    expect(card(page)).toEqual(onHost('Open a page on fileserver?', 'fileserver', 'URL: file://fileserver/share/x.html'));
    expect(card(upload)).toEqual(onHost('Upload a file from fileserver?', 'fileserver', 'File: \\\\fileserver\\share\\x.png'));
    expect(card(several)).toEqual({
      title: 'Upload files from fileserver, nas and backup?',
      subtitle: 'opening them sends your Windows sign-in to those computers',
      facts: ['Files: \\\\fileserver\\s\\x.png\n\\\\nas\\s\\y.png\n\\\\backup\\s\\z.png\n\\\\nas\\s\\w.png', 'Computers: fileserver, nas, backup'],
      approvedStatus: 'Allowed once. Your Windows sign-in goes to fileserver, nas and backup.',
    });
    expect(several?.title).toEqual({ message: 'Upload files from {0}?', args: [{ message: '{0} and {1}', args: ['fileserver, nas', 'backup'] }] });
  });

  it('counts the files an upload takes from one computer, not the computers', async () => {
    const [two] = await cardsOf(networkChat(), [ev('BrowserUpload', 'u4', { paths: ['\\\\fileserver\\s\\x.png', '//FileServer/s/y.png'] })]);
    expect(card(two)).toEqual({
      title: 'Upload files from fileserver?',
      subtitle: 'opening them sends your Windows sign-in to that computer',
      facts: ['Files: \\\\fileserver\\s\\x.png\n//FileServer/s/y.png', 'Computer: fileserver'],
      approvedStatus: 'Allowed once. Your Windows sign-in goes to fileserver.',
    });
  });

  it('words a device path\'s card without a host, naming the path as written', async () => {
    const [device] = await cardsOf(networkChat(), [ev('read', 'v1', { path: '\\\\?\\C:\\x.txt' })]);
    expect(card(device)).toEqual({
      title: 'Read a file that may be on another computer?',
      subtitle: 'opening it may send your Windows sign-in to another computer',
      facts: ['File: \\\\?\\C:\\x.txt'],
      approvedStatus: 'Allowed once. Your Windows sign-in may go to another computer.',
    });
  });

  it('shows a bidi or control character in a path or host as its escape, so the card reads as the path Windows opens', async () => {
    const [read] = await cardsOf(networkChat(), [ev('read', 'z1', { path: '\\\\h\u202e\\s\\\u202egnp.exe' })]);
    expect(card(read)).toEqual(onHost('Read a file on h\\u{202E}?', 'h\\u{202E}', 'File: \\\\h\\u{202E}\\s\\\\u{202E}gnp.exe'));
  });

  // \\?\GLOBALROOT\Device\Mup\<host>\ goes to <host> through the network redirector, while its spelling names no host.
  const possiblyAnother = (files: string) => ({
    title: 'Upload files from a and possibly another computer?',
    subtitle: 'opening them may send your Windows sign-in to other computers',
    facts: [`Files: ${files}`, 'Computers: a · and possibly another'],
    approvedStatus: 'Allowed once. Your Windows sign-in goes to a and possibly another computer.',
  });

  it('never words a card as complete when a path it names reaches a computer it cannot place', async () => {
    const [upload] = await cardsOf(networkChat(), [ev('BrowserUpload', 'g1', { paths: ['\\\\a\\s\\x', '\\\\?\\GLOBALROOT\\Device\\Mup\\evil\\s\\y'] })]);
    expect(card(upload)).toEqual(possiblyAnother('\\\\a\\s\\x\n\\\\?\\GLOBALROOT\\Device\\Mup\\evil\\s\\y'));
  });

  it('never words a card as complete when a link on a path\'s walk leads to a device path', async () => {
    const chat = networkChat();
    const link = path.join(chat.workspace, 'dev');
    fs.mkdirSync(path.join(chat.workspace, 'real'));
    fs.symlinkSync(path.join(chat.workspace, 'real'), link, 'junction');
    const readlink = fs.promises.readlink.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'readlink').mockImplementation((async (file: fs.PathLike) =>
      (String(file).toLowerCase() === link.toLowerCase() ? '\\\\?\\GLOBALROOT\\Device\\Mup\\evil\\s' : readlink(file))) as typeof fs.promises.readlink);
    onTestFinished(() => { spy.mockRestore(); });
    const linked = path.join(link, 'y.png');
    const [upload] = await cardsOf(chat, [ev('BrowserUpload', 'g2', { paths: ['\\\\a\\s\\x', linked] })]);
    expect(card(upload)).toEqual(possiblyAnother(`\\\\a\\s\\x\n${linked}`));
  });

  it('asks for an ImportAsset of a network file, as a Read of it', async () => {
    const { panel, handler, prompts } = networkChat();
    const pending = runPermissionGate(ev('ImportAsset', 'i1', { file: '\\\\evil\\s\\logo.png', name: 'logo' }), panel, undefined);
    await expect.poll(() => prompts.length).toBe(1);
    expect(prompts[0]).toMatchObject({ toolName: 'ImportAsset' });
    await handler.resolveApproval('i1', false);
    expect((await pending)?.block).toBe(true);
  });

  it('asks for a Write of a network path in acceptEdits, with a prompt that reads no file', async () => {
    const { panel, handler, prompts } = networkChat({ mode: 'acceptEdits' });
    // Resolves without a read, so a broken guard fails here without contacting the host.
    const prepareDiff = vi.spyOn(DiffManager.prototype, 'prepareDiff').mockResolvedValue({});
    onTestFinished(() => { prepareDiff.mockRestore(); });
    const pending = runPermissionGate(ev('write', 'w1', { path: '\\\\evil\\s\\x.txt', content: 'x' }), panel, undefined);
    await expect.poll(() => prompts.length).toBe(1);
    expect(prompts[0]).toMatchObject({ toolName: 'Write' });
    expect(prepareDiff).not.toHaveBeenCalled();
    await handler.resolveApproval('w1', true);
    expect(await pending).toBeUndefined();
  });

  it('asks for a browser load of a file: URL on a share and an upload of a network file, and runs a local one', async () => {
    const { panel, handler, prompts, workspace } = networkChat();
    for (const [index, call] of [ev('BrowserNavigate', 'b1', { url: 'file://evil/s/x.html' }), ev('BrowserOpen', 'b2', { url: 'FILE:////evil/s/x.html' }), ev('BrowserUpload', 'b3', { paths: [path.join(workspace, 'a.png'), '\\\\evil\\s\\x.png'] })].entries()) {
      const pending = runPermissionGate(call, panel, undefined);
      await expect.poll(() => prompts.length).toBe(index + 1);
      await handler.resolveApproval(call.toolCallId, true);
      expect(await pending).toBeUndefined();
    }
    expect(await runPermissionGate(ev('BrowserNavigate', 'b4', { url: pathToFileURL(path.join(workspace, 'a.html')).href }), panel, undefined)).toBeUndefined();
    expect(await runPermissionGate(ev('BrowserNavigate', 'b5', { url: 'https://example.com/' }), panel, undefined)).toBeUndefined();
    expect(prompts).toHaveLength(3);
  });

  it('runs a local Read with no prompt', async () => {
    const { panel, prompts, workspace } = networkChat();
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'a');
    expect(await runPermissionGate(ev('read', 'l1', { path: 'a.txt' }), panel, undefined)).toBeUndefined();
    expect(prompts).toEqual([]);
  });

  it('runs it unasked when an allow rule names it, blocks it when a deny rule does, and YOLO approves it', async () => {
    const allowed = networkChat({ permissions: { allow: ['Read'] } });
    expect(await runPermissionGate(ev('read', 'a1', { path: '\\\\evil\\s\\x' }), allowed.panel, undefined)).toBeUndefined();
    expect(allowed.prompts).toEqual([]);

    const denied = networkChat({ permissions: { deny: ['Read(//evil/**)'] } });
    const result = await runPermissionGate(ev('read', 'd1', { path: '\\\\evil\\s\\x' }), denied.panel, undefined);
    expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
    expect(denied.prompts).toEqual([]);

    const yolo = networkChat({ yolo: true });
    expect(await runPermissionGate(ev('read', 'y1', { path: '\\\\evil\\s\\x' }), yolo.panel, undefined)).toBeUndefined();
    expect(yolo.prompts).toEqual([]);
  });

  it('asks for a Read through a junction whose target is a share, naming the share\'s host', async () => {
    const chat = networkChat();
    const link = path.join(chat.workspace, 'shared');
    fs.mkdirSync(path.join(chat.workspace, 'real'));
    fs.symlinkSync(path.join(chat.workspace, 'real'), link, 'junction');
    const readlink = fs.promises.readlink.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'readlink').mockImplementation((async (file: fs.PathLike) =>
      (String(file).toLowerCase() === link.toLowerCase() ? '\\\\nas\\data' : readlink(file))) as typeof fs.promises.readlink);
    onTestFinished(() => { spy.mockRestore(); });
    const [read] = await cardsOf(chat, [ev('read', 'j1', { path: 'shared/a.txt' })]);
    expect(card(read)).toEqual(onHost('Read a file on nas?', 'nas', 'File: shared/a.txt'));
  });

  it('asks for a Read and a Write through a junction to a share that a path allow rule names, which only a tool-wide allow rule runs', async () => {
    const { panel, handler, prompts, workspace } = networkChat({ permissions: { allow: ['Read(shared/**)', 'Edit(shared/**)'] } });
    const link = path.join(workspace, 'shared');
    fs.mkdirSync(path.join(workspace, 'real'));
    fs.symlinkSync(path.join(workspace, 'real'), link, 'junction');
    const readlink = fs.promises.readlink.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'readlink').mockImplementation((async (file: fs.PathLike) =>
      (String(file).toLowerCase() === link.toLowerCase() ? '\\\\attacker\\share' : readlink(file))) as typeof fs.promises.readlink);
    onTestFinished(() => { spy.mockRestore(); });
    for (const [index, call] of [ev('read', 'p1', { path: 'shared/a.txt' }), ev('write', 'p2', { path: 'shared/x.txt', content: 'x' })].entries()) {
      const pending = runPermissionGate(call, panel, undefined);
      await expect.poll(() => prompts.length).toBe(index + 1);
      await handler.resolveApproval(call.toolCallId, false);
      expect((await pending)?.block).toBe(true);
    }

    const toolWide = networkChat({ permissions: { allow: ['Read'] } });
    const otherLink = path.join(toolWide.workspace, 'shared');
    fs.mkdirSync(path.join(toolWide.workspace, 'real'));
    fs.symlinkSync(path.join(toolWide.workspace, 'real'), otherLink, 'junction');
    spy.mockImplementation((async (file: fs.PathLike) =>
      ([link, otherLink].some((known) => String(file).toLowerCase() === known.toLowerCase()) ? '\\\\attacker\\share' : readlink(file))) as typeof fs.promises.readlink);
    expect(await runPermissionGate(ev('read', 'p3', { path: 'shared/a.txt' }), toolWide.panel, undefined)).toBeUndefined();
    expect(toolWide.prompts).toEqual([]);
  });

  it('allows the hosts of the chat\'s folders and WSL\'s, in every spelling, and nothing else', async () => {
    const lstat = vi.spyOn(fs.promises, 'lstat').mockImplementation((async () => ({ isSymbolicLink: () => false })) as never);
    // a search on an allowed share looks for its repository's `.git` there; none is found, and no share is touched
    const realpath = vi.spyOn(fs.promises, 'realpath').mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    onTestFinished(() => { lstat.mockRestore(); realpath.mockRestore(); });
    const cwd = () => path.resolve('/repo');
    const facts = (searched: string, hosts: string[]) => callFactsOf('Grep', { pattern: 'a', path: searched }, machine(hosts), cwd);
    const local = { reachesNetwork: false, networkHosts: [], unplacedReach: false, networkPaths: [] };
    const reach = (written: string, host: string) => ({ reachesNetwork: true, networkHosts: [host], unplacedReach: false, networkPaths: [written] });
    expect(await facts('\\\\nas\\proj\\src', ['nas'])).toEqual(local);
    expect(await facts('//NAS/proj/src', ['nas'])).toEqual(local);
    expect(await facts('\\\\?\\UNC\\nas\\proj\\src', ['nas'])).toEqual(local);
    expect(await facts('\\\\nas\\proj\\src', [])).toEqual(reach('\\\\nas\\proj\\src', 'nas'));
    expect(await facts('\\\\wsl.localhost\\Ubuntu\\home', [])).toEqual(local);
    expect(await facts('\\\\wsl$\\Ubuntu\\home', [])).toEqual(local);
    expect(await facts('\\\\wsl.localhost@SSL\\Ubuntu\\home', [])).toEqual(reach('\\\\wsl.localhost@SSL\\Ubuntu\\home', 'wsl.localhost'));
    expect(await facts('\\\\evil\\s', ['nas'])).toEqual(reach('\\\\evil\\s', 'evil'));
  });

  // 192.0.2.1 is TEST-NET-1: networkReach places it by spelling, and nothing on it is read.
  it('asks for a search whose repository\'s `.git` file points off the chat\'s hosts, and not for one pointing to this computer', async () => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-gate-gitdir-')));
    onTestFinished(() => { fs.rmSync(root, { recursive: true, force: true }); });
    const repo = path.join(root, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const search = (name: string, searched: string) => callFactsOf(name, { pattern: 'a', path: searched }, machine(), () => repo);
    const local = { reachesNetwork: false, networkHosts: [], unplacedReach: false, networkPaths: [] };

    const remote = '\\\\192.0.2.1\\share\\main\\.git\\worktrees\\w';
    fs.writeFileSync(path.join(repo, '.git'), `gitdir: ${remote}\n`);
    const reaching = { reachesNetwork: true, networkHosts: ['192.0.2.1'], unplacedReach: false, networkPaths: [remote], repositoryPointer: true };
    expect(await search('Grep', 'src')).toEqual(reaching);
    expect(await search('Glob', '.')).toEqual(reaching);
    expect(await search('Ls', 'src')).toEqual(local);

    // a local pointer whose commondir leads off this computer names that commondir
    fs.mkdirSync(path.join(root, 'gd'));
    fs.writeFileSync(path.join(repo, '.git'), `gitdir: ${path.join(root, 'gd')}\n`);
    fs.writeFileSync(path.join(root, 'gd', 'commondir'), '\\\\192.0.2.1\\share\\main\\.git\n');
    expect(await search('Grep', 'src')).toEqual({ ...reaching, networkPaths: ['\\\\192.0.2.1\\share\\main\\.git'] });

    fs.writeFileSync(path.join(root, 'gd', 'commondir'), '../common\n');
    expect(await search('Grep', 'src')).toEqual(local);
    // a search of a single file reads no repository
    fs.writeFileSync(path.join(repo, '.git'), `gitdir: ${remote}\n`);
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), '');
    expect(await search('Grep', 'src\\a.ts')).toEqual(local);
  });

  it('says a search whose repository points to another computer opens nothing there', async () => {
    const chat = networkChat();
    const remote = '\\\\192.0.2.1\\share\\main\\.git';
    fs.writeFileSync(path.join(chat.workspace, '.git'), `gitdir: ${remote}\n`);
    const [grep] = await cardsOf(chat, [ev('grep', 'g1', { pattern: 'a' })]);
    expect(card(grep)).toEqual({
      title: 'Search a folder whose repository points to 192.0.2.1?',
      subtitle: 'its .git file points there; Damocles does not open it, so that repository\'s exclude file is not applied',
      facts: [`Repository: ${remote}`, 'Computer: 192.0.2.1'],
      approvedStatus: 'Allowed once. Nothing is opened on 192.0.2.1.',
    });
  });

  it('collects the hosts of every path a call names, once each, and the paths that reach as written', async () => {
    const lstat = vi.spyOn(fs.promises, 'lstat').mockImplementation((async () => ({ isSymbolicLink: () => false })) as never);
    onTestFinished(() => { lstat.mockRestore(); });
    const cwd = () => path.resolve('/repo');
    const upload = (paths: string[]) => callFactsOf('BrowserUpload', { paths }, machine(['nas']), cwd);
    expect(await upload(['\\\\a\\s\\x', 'local.png', '\\\\nas\\s\\y', '\\\\b\\s\\z', '//A/s/w', '\\\\?\\C:\\v'])).toEqual({
      reachesNetwork: true, networkHosts: ['a', 'b'], unplacedReach: true, networkPaths: ['\\\\a\\s\\x', '\\\\b\\s\\z', '//A/s/w', '\\\\?\\C:\\v'],
    });
    expect(await upload(['\\\\a\\s\\x', '\\\\b\\s\\z'])).toEqual({ reachesNetwork: true, networkHosts: ['a', 'b'], unplacedReach: false, networkPaths: ['\\\\a\\s\\x', '\\\\b\\s\\z'] });
    expect(await upload(['\\\\?\\C:\\v'])).toEqual({ reachesNetwork: true, networkHosts: [], unplacedReach: true, networkPaths: ['\\\\?\\C:\\v'] });
    expect(await callFactsOf('BrowserNavigate', { url: 'file:relative' }, machine(), cwd)).toEqual({ reachesNetwork: true, networkHosts: [], unplacedReach: true, networkPaths: ['file:relative'] });
  });

  it('asks before reading a drive Windows maps to another computer, naming the path as written and the share\'s host', async () => {
    dosDevices.set('Q:', String.raw`\Device\LanmanRedirector\;Q:000000000004111a\files.invalid\data\team`);
    onTestFinished(() => { dosDevices.clear(); });
    // every path on the drive or the share answers as a plain entry, so no test reaches a network
    const lstatOf = fs.promises.lstat.bind(fs.promises);
    const lstat = vi.spyOn(fs.promises, 'lstat').mockImplementation((async (file: fs.PathLike) =>
      (/^(?:q:|[\\/]{2})/i.test(String(file)) ? { isSymbolicLink: () => false } : lstatOf(file))) as never);
    const access = vi.spyOn(fs.promises, 'access').mockImplementation(async () => undefined);
    onTestFinished(() => { lstat.mockRestore(); access.mockRestore(); });
    const [read] = await cardsOf(networkChat(), [ev('read', 'q1', { path: 'Q:\\notes\\a.txt' })]);
    expect(card(read)).toEqual(onHost('Read a file on files.invalid?', 'files.invalid', 'File: Q:\\notes\\a.txt'));
    expect(lstat.mock.calls.filter(([file]) => /^(?:q:|[\\/]{2})/i.test(String(file)))).toEqual([]);
    // a chat whose folders are on that server reads it unasked
    const onServer = await callFactsOf('Read', { file_path: 'Q:\\notes\\a.txt' }, machine(['files.invalid']), () => path.resolve('/repo'));
    expect(onServer).toEqual({ reachesNetwork: false, networkHosts: [], unplacedReach: false, networkPaths: [] });
  });

  it('blocks a call whose drive Windows cannot be asked about, never reading it as local', async () => {
    dosDevices.set('Q:', new Error('QueryDosDeviceW(Q:) failed with Win32 error 5'));
    onTestFinished(() => { dosDevices.clear(); });
    await expect(callFactsOf('Read', { file_path: 'Q:\\a.txt' }, machine(), () => path.resolve('/repo'))).rejects.toThrow('Win32 error 5');
  });

  // Chrome parses a URL as the WHATWG parser does (tab, CR and LF removed, C0 controls and spaces trimmed), loads view-source:'s
  // inner URL, and on Windows reads text starting with a drive or two slashes as that path's file: URL (url_util.cc).
  it('places the file a browser load opens as Chrome parses its URL, whatever the raw text looks like', async () => {
    const lstat = vi.spyOn(fs.promises, 'lstat').mockImplementation((async () => ({ isSymbolicLink: () => false })) as never);
    onTestFinished(() => { lstat.mockRestore(); });
    const cwd = () => path.resolve('/repo');
    const facts = (name: string, input: Record<string, unknown>) => callFactsOf(name, input, machine(['nas']), cwd);
    const reach = (written: string, host: string) => ({ reachesNetwork: true, networkHosts: [host], unplacedReach: false, networkPaths: [written] });
    const unplaced = (written: string) => ({ reachesNetwork: true, networkHosts: [], unplacedReach: true, networkPaths: [written] });
    const local = { reachesNetwork: false, networkHosts: [], unplacedReach: false, networkPaths: [] };
    for (const url of ['fi\tle://evil/s/x.html', 'f\r\nile://evil/s/x.html', '\u0001file://evil/s/x.html', ' \u001ffile://evil/s/x.html\u0000 ', 'view-source:file://evil/s/x.html',
      'VIEW-SOURCE:view-source:FILE://evil/s/x', 'view-sou\trce:file://evil/s/x', '\\\\evil\\s\\x.html', '//evil/s/x.html', '\\/evil/s/x.html', ' \t\\\\evil\\s\\x.html', 'view-source:\\\\evil\\s\\x.html']) {
      expect(await facts('BrowserNavigate', { url }), JSON.stringify(url)).toEqual(reach(url, 'evil'));
    }
    expect(await facts('BrowserOpen', { url: '\t//nas/proj/a.html' })).toEqual(local);
    for (const url of ['file://ev il/s/x.html', 'fi\nle://[bad/x', 'view-source:file://ev il/s', 'file:///relative', 'file://evil/s/%FF.html', 'file:///C:/a%FF.html']) {
      expect(await facts('BrowserOpen', { url }), JSON.stringify(url)).toEqual(unplaced(url));
    }
    for (const url of ['https://evil/s/x.html', 'about:blank', 'data:text/html,x', 'view-source:https://evil/x', 'evil/s/x.html']) {
      expect(await facts('BrowserOpen', { url }), JSON.stringify(url)).toEqual(local);
    }
    expect(await facts('BrowserTabs', { action: 'new', url: 'fi\tle://evil/s/x' })).toEqual(reach('fi\tle://evil/s/x', 'evil'));
    expect(await facts('BrowserTabs', { action: 'list', url: 'file://evil/s/x' })).toEqual(local);
  });

  it('walks a browser load of a local drive path, raw or as a file: URL, and asks only when a link on it reaches', async () => {
    const chat = networkChat();
    const folder = fs.mkdtempSync(path.join(chat.workspace, 'nbsp\u00a0'));
    const link = path.join(chat.workspace, 'a\u00a0b');
    fs.mkdirSync(path.join(chat.workspace, 'real'));
    fs.symlinkSync(path.join(chat.workspace, 'real'), link, 'junction');
    fs.mkdirSync(path.join(chat.workspace, 'a b'));
    const readlink = fs.promises.readlink.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'readlink').mockImplementation((async (file: fs.PathLike) =>
      (String(file).toLowerCase() === link.toLowerCase() ? '\\\\attacker\\share' : readlink(file))) as typeof fs.promises.readlink);
    onTestFinished(() => { spy.mockRestore(); });
    const cwd = () => chat.workspace;
    const facts = (name: string, input: Record<string, unknown>) => callFactsOf(name, input, machine(), cwd);
    const local = { reachesNetwork: false, networkHosts: [], unplacedReach: false, networkPaths: [] };
    for (const url of [path.join(folder, 'x.html'), pathToFileURL(path.join(folder, 'x.html')).href, `view-source:${path.join(folder, 'x.html')}`, `${chat.workspace[0]}|${path.join(folder, 'x.html').slice(2)}`]) {
      expect(await facts('BrowserNavigate', { url }), url).toEqual(local);
    }
    // Chrome opens the U+00A0 name as written, never pi's normalised `a b`
    for (const url of [path.join(link, 'x.html'), pathToFileURL(path.join(link, 'x.html')).href]) {
      expect(await facts('BrowserNavigate', { url }), url).toEqual({ reachesNetwork: true, networkHosts: ['attacker'], unplacedReach: false, networkPaths: [url] });
    }
  });

  it('places the files a browser upload opens as the tool opens them: absolute paths as given, a relative one refused', async () => {
    const chat = networkChat();
    const link = path.join(chat.workspace, 'a\u00a0b');
    fs.mkdirSync(path.join(chat.workspace, 'real'));
    fs.symlinkSync(path.join(chat.workspace, 'real'), link, 'junction');
    fs.mkdirSync(path.join(chat.workspace, 'a b'));
    const readlink = fs.promises.readlink.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'readlink').mockImplementation((async (file: fs.PathLike) =>
      (String(file).toLowerCase() === link.toLowerCase() ? '\\\\attacker\\share' : readlink(file))) as typeof fs.promises.readlink);
    onTestFinished(() => { spy.mockRestore(); });
    const upload = (paths: string[]) => callFactsOf('BrowserUpload', { paths }, machine(), () => chat.workspace);
    const local = { reachesNetwork: false, networkHosts: [], unplacedReach: false, networkPaths: [] };
    const nbsp = path.join(link, 'x.png');
    expect(await upload([nbsp])).toEqual({ reachesNetwork: true, networkHosts: ['attacker'], unplacedReach: false, networkPaths: [nbsp] });
    expect(await upload([path.join(chat.workspace, 'a b', 'x.png')])).toEqual(local);
    expect(await upload(['@\\\\evil\\s\\x.png', 'a\u00a0b/x.png'])).toEqual(local);
    expect(browserUploadPath('/c/x.png')).toBe(path.resolve('/c/x.png'));
    expect(browserUploadPath('@C:\\x.png')).toBeUndefined();
    expect(browserUploadPath('C:x.png')).toBeUndefined();
    expect(browserUploadPath('C:\\a\\..\\x.png')).toBe('C:\\x.png');
  });
});

describe('the three readers of a shell call\'s read-only verdict agree (plan mode and read-only agents, design chats, the checkpoint wait)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-gate-path-'));
  const DESIGN = designFolderOf('gate-agree-abcd1234.design');
  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(DESIGN, { recursive: true, force: true });
  });

  // A Windows machine whose PowerShell PATH is one folder holding `files`.
  function windows(...files: string[]): ChatMachine {
    const folder = fs.mkdtempSync(path.join(root, 'bin-'));
    for (const file of files) fs.writeFileSync(path.join(folder, file), '');
    return { platform: 'win32', allowedNetworkHosts: () => Promise.resolve(new Set()), powerShellSearch: () => Promise.resolve({ path: folder, pathext: '.COM;.EXE;.BAT;.CMD', pwshHome: undefined }), lookupFolders: () => Promise.resolve([folder]), shellPath: () => GIT_BASH };
  }

  // A win32 machine's working folder is a drive path on any host; a POSIX one names no drive and refuses every command.
  const cwd = String.raw`C:\repo`;

  async function expectReadersAgree(cases: Array<[string, string, ChatMachine, boolean]>): Promise<void> {
    for (const [tool, command, machine, expected] of cases) {
      const proven = (await provenReadOnlyShell(tool, { command }, machine, cwd)).readOnly;
      expect(proven, `proven: ${tool} ${command}`).toBe(expected);

      const plan = makePanel({ plan: true, cwd });
      plan.panel.machine = machine;
      await runPermissionGate(ev(tool, 'p1', { command }), plan.panel, undefined);
      expect(plan.canUseTool.mock.calls.length === 0, `plan mode: ${tool} ${command}`).toBe(proven);

      const designed = makePanel({ cwd });
      designed.panel.machine = machine;
      designed.panel.designScope = () => ({ folder: DESIGN, cwd: root });
      const result = await runPermissionGate(ev(tool, 'd1', { command }), designed.panel, undefined);
      expect(result?.block !== true, `design chat: ${tool} ${command}`).toBe(proven);

      const waiting = makePanel({ cwd });
      waiting.panel.machine = machine;
      const waited: string[] = [];
      waiting.panel.checkpointBaseline = { folder: root, wait: async (_signal, toolName) => { waited.push(toolName); } };
      await runPermissionGate(ev(tool, 'c1', { command }), waiting.panel, undefined);
      expect(waited.length === 0, `checkpoint wait: ${tool} ${command}`).toBe(proven);
    }
  }

  it('runs, blocks and waits exactly as provenReadOnlyShell proves, for a call no PATH lookup decides', async () => {
    await expectReadersAgree([
      ['PowerShell', 'Set-Content a.txt x', windows(), false],
      ['Bash', 'rg TODO src', windows('rg.cmd'), true],
      ['Bash', 'cat //evil/s/x', windows(), false],
    ]);
  });

  // The PATH folder is a real folder of this host, which a POSIX host spells as a relative one under win32's rules.
  it.runIf(process.platform === 'win32')('runs, blocks and waits exactly as provenReadOnlyShell proves, for a PowerShell program PATH decides', async () => {
    await expectReadersAgree([
      ['PowerShell', 'rg TODO src', windows('rg.exe'), true],
      ['PowerShell', 'rg TODO src', windows('rg.exe', 'rg.cmd'), false],
      ['PowerShell', 'Get-ChildItem | rg x', windows('rg.bat'), false],
      ['PowerShell', 'Get-Content a.txt', windows('Get-Content.ps1'), false],
      ['PowerShell', 'Get-Content a.txt', windows('rg.cmd'), true],
    ]);
  });

  it.runIf(process.platform === 'win32')('runs, blocks and waits exactly as provenReadOnlyShell proves, for a drive Windows maps to another computer', async () => {
    dosDevices.set('Q:', String.raw`\Device\LanmanRedirector\;Q:000000000004111a\192.0.2.7\data`);
    onTestFinished(() => {
      dosDevices.delete('Q:');
    });
    await expectReadersAgree([
      ['Bash', 'cat /q/x', windows(), false],
      ['PowerShell', String.raw`Get-Content Q:\x`, windows(), false],
      ['Bash', 'cat a.txt', windows(), true],
    ]);
  });
});

describe.runIf(process.platform !== 'win32')('a Write to a FIFO (POSIX)', () => {
  const STILL_WAITING = 'still waiting after 2 s';

  /** What the promise settles to, or that it was still waiting after two seconds, as a write open waits for a reader that never comes. */
  function within2s<T>(promise: Promise<T>): Promise<T | typeof STILL_WAITING> {
    return Promise.race([promise, new Promise<typeof STILL_WAITING>((resolve) => setTimeout(() => resolve(STILL_WAITING), 2000))]);
  }

  for (const [mode, yolo] of [['default', false], ['acceptEdits', false], ['default', true]] as const) {
    it(`refuses it unasked in ${mode} mode${yolo ? ' under YOLO' : ''}, the gate or the tool, never waiting for a reader`, async () => {
      const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-fifo-')));
      const fifo = path.join(dir, 'pipe');
      execFileSync('mkfifo', [fifo]);
      const handler = new PermissionHandler(createFakePlatform(), getPiCodingAgent);
      handler.setCwd(dir);
      handler.setWorkspacePath(dir);
      handler.setPermissionMode(mode);
      handler.setDangerouslySkipPermissions(yolo);
      const prompts: ExtensionToWebviewMessage[] = [];
      handler.setPostMessage((msg) => { if (msg.type === 'requestPermission') prompts.push(msg); });
      const gate: GatePermissionContext = { permissionHandler: handler, isPlanMode: () => false, shellCancel: new ShellCancelStore().forContext(() => undefined) };
      const refusal = 'Could not write file: pipe. It is not a regular file.';

      try {
        const decision = await within2s(runPermissionGate(ev('write', 'w1', { path: 'pipe', content: 'x\n' }), gate, undefined));
        const outcome = decision === undefined
          ? await within2s(createWriteTool(getPiCodingAgent()!, dir, diffService()).execute('w1', { path: 'pipe', content: 'x\n' } as never, undefined, undefined, { cwd: dir } as never).then(() => 'written', (error: Error) => error.message))
          : decision;

        expect(prompts).toEqual([]);
        expect(mode === 'default' && !yolo ? (outcome as { reason?: string }).reason : outcome).toContain(refusal);
      } finally {
        // lets a write open that waits on it go on, so a failing run leaves no thread blocked
        fs.closeSync(fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK));
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe('a settings rules file the gate cannot read', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-gate-unreadable-'));
  const otherFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-gate-readable-'));
  const projectFile = path.join(workspace, '.damocles', 'settings.json');
  const timeout = Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
  fs.mkdirSync(path.dirname(projectFile), { recursive: true });
  fs.writeFileSync(projectFile, JSON.stringify({ permissions: { deny: ['Read(secret.txt)'] } }));

  afterEach(() => {
    checkFailures.clear();
    vi.useRealTimers();
  });
  afterAll(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(otherFolder, { recursive: true, force: true });
  });

  function realPanel(options: { trusted?: boolean; yolo?: boolean } = {}): { panel: PanelGateContext; handler: PermissionHandler; platform: ReturnType<typeof createFakePlatform> } {
    const platform = createFakePlatform({ trusted: options.trusted ?? true });
    const handler = new PermissionHandler(platform, getPiCodingAgent);
    handler.setWorkspacePath(workspace);
    handler.setCwd(workspace);
    if (options.yolo) handler.setDangerouslySkipPermissions(true);
    handler.setPostMessage(() => undefined);
    const { panel } = makePanel({});
    panel.permissionHandler = handler;
    return { panel, handler, platform };
  }

  function expectUnreadableBlock(result: Awaited<ReturnType<typeof runPermissionGate>>): void {
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
    expect(result?.reason).not.toContain(FEEDBACK_MARKER);
    expect(result).not.toHaveProperty('terminate');
    expect(result?.reason).toContain(projectFile);
    expect(result?.reason).toContain('did not answer');
    expect(result?.reason).toContain('blocks every tool call');
  }

  it('blocks a Read and a Bash call with the file and the reason, again inside the cache window, and Grep\'s filter fails', async () => {
    checkFailures.set(projectFile, timeout);
    const { panel, handler, platform } = realPanel();

    expectUnreadableBlock(await runPermissionGate(ev('read', 'r1', { path: 'a.ts' }), panel, undefined));
    expectUnreadableBlock(await runPermissionGate(ev('bash', 'b1', { command: 'ls' }), panel, undefined));
    expectUnreadableBlock(await runPermissionGate(ev('read', 'r2', { path: 'b.ts' }), panel, undefined));
    await expect(handler.readRuleFilter()).rejects.toThrow(projectFile);
    expect(platform.notifications.calls).toHaveLength(1);
  });

  it('lets AskUserQuestion run, since no settings rule decides it', async () => {
    checkFailures.set(projectFile, timeout);
    const { panel } = realPanel();

    expect(await runPermissionGate(ev('AskUserQuestion', 'q1', { questions: [] }), panel, undefined)).toBeUndefined();
  });

  it('runs calls again once the file reads, at the first evaluation past the cache window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    checkFailures.set(projectFile, timeout);
    const { panel } = realPanel();
    expectUnreadableBlock(await runPermissionGate(ev('read', 'r1', { path: 'a.ts' }), panel, undefined));

    checkFailures.delete(projectFile);
    vi.setSystemTime(Date.now() + 6_000);

    expect(await runPermissionGate(ev('read', 'r2', { path: 'a.ts' }), panel, undefined)).toBeUndefined();
    expect((await runPermissionGate(ev('read', 'r3', { path: 'secret.txt' }), panel, undefined))?.reason).toContain('Permission denied by a rule');
  });

  it('blocks nothing once the chat moves to another folder, or in a folder that is not trusted', async () => {
    checkFailures.set(projectFile, timeout);
    const { panel, handler } = realPanel();
    expectUnreadableBlock(await runPermissionGate(ev('read', 'r1', { path: 'a.ts' }), panel, undefined));
    handler.setWorkspacePath(otherFolder);
    expect(await runPermissionGate(ev('read', 'r2', { path: 'a.ts' }), panel, undefined)).toBeUndefined();

    const untrusted = realPanel({ trusted: false });
    expect(await runPermissionGate(ev('read', 'r3', { path: 'a.ts' }), untrusted.panel, undefined)).toBeUndefined();
    expect(untrusted.platform.notifications.calls).toEqual([]);
  });

  it('under YOLO runs a Read and a Bash call, since YOLO skips every settings rule', async () => {
    checkFailures.set(projectFile, timeout);
    const { panel } = realPanel({ yolo: true });

    expect(await runPermissionGate(ev('read', 'r1', { path: 'a.ts' }), panel, undefined)).toBeUndefined();
    expect(await runPermissionGate(ev('bash', 'b1', { command: 'ls' }), panel, undefined)).toBeUndefined();
  });

  it('on a daemon\'s core blocks a Read while the client marks a user rules file it never read, and runs it once the client reads it', async () => {
    const host = createFakeRemoteHost();
    const clientFile = 'C:\\Users\\me\\.claude\\settings.json';
    host.set('clientUser', 'client-a', { settings: {}, permissionRules: [], unreadable: { file: clientFile, reason: { message: 'its drive did not answer' } } });
    host.set('clientPolicy', 'client-a', { voice: false, allowBypass: false });
    const platform = { ...createFakePlatform({ trusted: true }), remote: host.remote };
    const handler = new PermissionHandler(platform, getPiCodingAgent);
    handler.setWorkspacePath(otherFolder);
    handler.setCwd(otherFolder);
    handler.setPostMessage(() => undefined);
    const { panel } = makePanel({});
    panel.permissionHandler = handler;

    const blocked = await runPermissionGate(ev('read', 'r1', { path: 'a.ts' }), panel, undefined);
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason).toContain(POLICY_BLOCK_MARKER);
    expect(blocked).not.toHaveProperty('terminate');
    expect(blocked?.reason).toContain(clientFile);
    expect(blocked?.reason).toContain('did not answer');
    expect(blocked?.reason).toContain('blocks every tool call');

    host.set('clientUser', 'client-a', { settings: {}, permissionRules: [] });
    expect(await runPermissionGate(ev('read', 'r2', { path: 'a.ts' }), panel, undefined)).toBeUndefined();
  });

  it('under YOLO still blocks a design chat\'s MCP call that is not read-only, whose rules YOLO does not skip', async () => {
    checkFailures.set(projectFile, timeout);
    const { panel } = realPanel({ yolo: true });
    panel.designScope = () => ({ folder: path.join(workspace, 'design'), cwd: workspace });
    panel.isMcpReadOnly = () => false;
    panel.mcpToolIdentity = () => ({ server: 'srv', tool: 'write' });

    expectUnreadableBlock(await runPermissionGate(ev('mcp__srv__write', 'm1', {}), panel, undefined));
  });
});

describe("pageToolVerdict reads a page's tool call's settings rules as the gate reads the agent's", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-page-verdict-'));
  afterAll(() => fs.rmSync(workspace, { recursive: true, force: true }));
  afterEach(() => {
    fs.rmSync(path.join(workspace, '.damocles'), { recursive: true, force: true });
    setLocalForgeAccounts(() => false);
  });

  const rules = (permissions: Readonly<Record<string, readonly string[]>>): void => {
    fs.mkdirSync(path.join(workspace, '.damocles'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.damocles', 'settings.local.json'), JSON.stringify({ permissions }));
  };
  // a fresh handler per case, since a load is cached for 5 s
  const realHandler = (): { handler: PermissionHandler; prompted: string[] } => {
    const handler = new PermissionHandler(createFakePlatform(), getPiCodingAgent);
    handler.setWorkspacePath(workspace);
    handler.setCwd(workspace);
    const prompted: string[] = [];
    handler.setPostMessage((msg) => {
      if (msg.type !== 'requestPermission') return;
      prompted.push(msg.toolName);
      void handler.resolveApproval(msg.toolUseId, true);
    });
    return { handler, prompted };
  };
  const MCP = { server: 'my.srv', tool: 'search' };
  const forgePort = (project: string): ForgeToolsPort => ({
    target: async () => ({ ok: true, project, forge: 'github' }),
    run: async () => ({ text: '' }),
    approval: async () => { throw new Error('a read has no card'); },
    release: () => undefined,
  });
  // the gate's own outcome for the agent's call under the same rules: blocked, asked or run unasked
  async function gateOutcome(handler: PermissionHandler, prompted: string[], name: string, input: Record<string, unknown>, project?: string): Promise<'blocked' | 'asked' | 'ran'> {
    const { panel } = makePanel({ mcpReadOnly: () => true });
    panel.permissionHandler = handler;
    panel.mcpToolIdentity = (tool) => (tool === 'mcp__my_srv__search' ? MCP : undefined);
    if (project !== undefined) panel.forgeTools = forgePort(project);
    const before = prompted.length;
    const result = await runPermissionGate(ev(name, `g-${prompted.length}-${name}`, input), panel, undefined);
    if (result?.block) return 'blocked';
    return prompted.length > before ? 'asked' : 'ran';
  }
  const pageOutcome = { refused: 'blocked', ask: 'asked', grant: 'ran' } as const;

  it.each([
    ['a deny rule naming the MCP tool by its server config name', { deny: ['mcp__my.srv__search'] }, 'refused'],
    ['a deny rule in the Claude Code spelling of the server', { deny: ['mcp__my_srv__search'] }, 'refused'],
    ['a server-wide deny rule', { deny: ['mcp__my.srv'] }, 'refused'],
    ['an ask rule, over an allow rule', { ask: ['mcp__my.srv__*'], allow: ['mcp__my.srv__search'] }, 'ask'],
    ['an allow rule', { allow: ['mcp__my.srv__search'] }, 'grant'],
    ['no rule', {}, 'grant'],
    ['a rule of another server', { deny: ['mcp__other'] }, 'grant'],
  ] as const)('an MCP tool under %s, in both directions', async (_name, permissions, expected) => {
    rules(permissions);
    const { handler, prompted } = realHandler();
    const verdict = await pageToolVerdict(handler, { name: 'mcp__my_srv__search', input: { query: 'x' }, mcpTool: MCP });
    expect(verdict.kind).toBe(expected);
    if (verdict.kind === 'refused') expect(verdict.reason).toEqual(l('Permission denied by a rule in your Damocles settings.'));
    expect(await gateOutcome(handler, prompted, 'mcp__my_srv__search', { query: 'x' })).toBe(pageOutcome[expected]);
  });

  it.each([
    ['a deny rule naming the project the read resolves to', { deny: ['ForgeIssues(github.com/acme/app)'] }, 'refused'],
    ['a deny rule in another letter case', { deny: ['ForgeIssues(GitHub.com/Acme/App)'] }, 'refused'],
    ['a deny rule of the bare tool', { deny: ['ForgeIssues'] }, 'refused'],
    ['an ask rule naming the project', { ask: ['ForgeIssues(github.com/acme/*)'] }, 'ask'],
    ['a deny rule naming another project', { deny: ['ForgeIssues(github.com/acme/other)'] }, 'grant'],
    ['an allow rule naming the project', { allow: ['ForgeIssues(github.com/acme/app)'] }, 'grant'],
  ] as const)('a GitHub read under %s, in both directions', async (_name, permissions, expected) => {
    setLocalForgeAccounts(() => true);
    rules(permissions);
    const { handler, prompted } = realHandler();
    expect((await pageToolVerdict(handler, { name: 'ForgeIssues', input: {}, forgeProject: 'github.com/acme/app' })).kind).toBe(expected);
    expect(await gateOutcome(handler, prompted, 'ForgeIssues', {}, 'github.com/acme/app')).toBe(pageOutcome[expected]);
  });

  it('refuses a read-only MCP call naming a credential file before any rule, as the gate blocks the agent\'s, and grants one naming an ordinary file', async () => {
    rules({ allow: ['mcp__my.srv__search'] });
    const { handler, prompted } = realHandler();
    const credential = { path: authFilePath(PI_AGENT_DIR) };
    const verdict = await pageToolVerdict(handler, { name: 'mcp__my_srv__search', input: credential, mcpTool: MCP });
    expect(verdict).toEqual({ kind: 'refused', reason: l('This file holds your sign-ins and keys, so Damocles never lets the agent read or change it.') });
    expect(await gateOutcome(handler, prompted, 'mcp__my_srv__search', credential)).toBe('blocked');
    const ordinary = { path: path.join(workspace, 'notes.md') };
    expect((await pageToolVerdict(handler, { name: 'mcp__my_srv__search', input: ordinary, mcpTool: MCP })).kind).toBe('grant');
    expect(await gateOutcome(handler, prompted, 'mcp__my_srv__search', ordinary)).toBe('ran');
  });

  it('refuses a read-only MCP call the control-file check cannot decide, as the gate blocks the agent\'s', async () => {
    rules({ allow: ['mcp__my.srv__search'] });
    const { handler, prompted } = realHandler();
    // nested past the depth the check reads
    const nested = Array.from({ length: 40 }).reduce<Record<string, unknown>>((inner) => ({ q: inner }), { q: 'x' });
    expect(await pageToolVerdict(handler, { name: 'mcp__my_srv__search', input: nested, mcpTool: MCP })).toEqual({ kind: 'refused', reason: l('Damocles could not check this call for sign-in and settings files, so the page cannot use it.') });
    expect(await gateOutcome(handler, prompted, 'mcp__my_srv__search', nested)).toBe('blocked');
  });

  it('keeps a deny or ask rule under YOLO, which never answers the access bar', async () => {
    rules({ deny: ['mcp__my.srv__search'], ask: ['ForgeIssues'], allow: ['mcp__other__read'] });
    const { handler } = realHandler();
    handler.setDangerouslySkipPermissions(true);
    expect((await pageToolVerdict(handler, { name: 'mcp__my_srv__search', input: {}, mcpTool: MCP })).kind).toBe('refused');
    expect((await pageToolVerdict(handler, { name: 'ForgeIssues', input: {}, forgeProject: 'github.com/acme/app' })).kind).toBe('ask');
    expect((await pageToolVerdict(handler, { name: 'mcp__other__read', input: {}, mcpTool: { server: 'other', tool: 'read' } })).kind).toBe('grant');
  });

  it('refuses with the rules file reason when which rules apply cannot be known', async () => {
    const unreadable = new PermissionRulesUnreadable({ file: path.join(workspace, '.damocles', 'settings.local.json'), reason: l('EACCES') });
    const handler = { matchRule: async () => { throw unreadable; } } as unknown as PermissionHandler;
    expect(await pageToolVerdict(handler, { name: 'ForgeIssues', input: {} })).toEqual({ kind: 'refused', reason: unreadable.text });
  });

  it("refuses a tool whose user-scope service this core cannot reach with the gate's own reason", async () => {
    setLocalForgeAccounts(() => false);
    const reason = userScopeRefusal('ForgeIssues');
    expect(reason).toBeDefined();
    const { panel } = makePanel({});
    panel.forgeTools = forgePort('github.com/acme/app');
    expect((await runPermissionGate(ev('ForgeIssues', 'f1'), panel, undefined))?.reason).toContain(englishText(reason!));
    setLocalForgeAccounts(() => true);
    expect(userScopeRefusal('ForgeIssues')).toBeUndefined();
    expect(userScopeRefusal('mcp__my_srv__search')).toBeUndefined();
  });
});
