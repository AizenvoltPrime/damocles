import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach, onTestFinished } from 'vitest';
import { execFileSync, execSync } from 'child_process';
import type { ToolCallEvent } from '@earendil-works/pi-coding-agent';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { formatPolicyBlockReason, runPermissionGate, type GatePermissionContext, type PreToolUseHookGate } from '../permission-gate';
import { clearGateDetails, registerGateDetails, withGateDetails } from '../gate-details';
import { controlFileVerdict } from '../control-file-gate';
import { MAX_COMMAND_LENGTH, MAX_PARSED_COMMAND_LENGTH } from '../readonly-shell';
import { shellToolEnv } from '../tools/powershell-tool';
import { getPiCodingAgent, initPiLoader } from '../pi-loader';
import { PI_AGENT_DIR } from '../agent-dir';
import { computePlanFilePath, DAMOCLES_ARTIFACTS_DIR, DAMOCLES_DESIGNS_DIR, DAMOCLES_HOME_DIR, THEMES_DIR, WORKTREES_ROOT_DIR } from '../../paths';
import { serverDirIn } from '../../server-folder';
import { MCP_PACKAGES_DIR } from '../mcp/paths';
import { designFolderOf } from '../../design/design-paths';
import { FEEDBACK_MARKER, POLICY_BLOCK_MARKER } from '../../../shared/types/constants';
import { CONTROL_FILE_BLOCK_DETAIL_KEY } from '../../../shared/types/session';
import { PermissionHandler } from '../../permission-handler';
import { unreadableRulesText } from '../../permission-handler/rule-file-read';
import { l } from '../../l10n';
import { createFakePlatform, installFakePlatform } from '../../../__mocks__/fake-platform';
import type { ExtensionToWebviewMessage } from '../../../shared/types/messages';
import type { ControlFileBlock, ControlFileKind } from '../../../shared/types/permissions';
import { englishText } from '../../../shared/localized-text';
import { ShellCancelStore } from '../tools/shell-cancel-registry';
import type { ChatMachine } from '../proven-shell';
import { GIT_FSTAB, gitBashInstall } from './git-bash-fixture';

beforeAll(async () => {
  await initPiLoader();
});

type PermissionRequest = Extract<ExtensionToWebviewMessage, { type: 'requestPermission' }>;
type Mode = 'default' | 'acceptEdits' | 'plan';

const SESSION = 'session-a';

let calls = 0;
function ev(toolName: string, input: Record<string, unknown> = {}): ToolCallEvent {
  return { type: 'tool_call', toolName, toolCallId: `c${++calls}`, input } as unknown as ToolCallEvent;
}

const GIT_BASH = gitBashInstall();
const MACHINE: ChatMachine = {
  platform: process.platform,
  allowedNetworkHosts: () => Promise.resolve(new Set()),
  powerShellSearch: () => Promise.resolve({ path: '', pathext: undefined, pwshHome: undefined }),
  lookupFolders: () => Promise.resolve([]),
  homeFolders: () => Promise.resolve([os.homedir()]),
  shellPath: () => GIT_BASH,
};

const tmp = (prefix: string): string => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const roots: string[] = [];
afterAll(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });

function write(file: string, content = '{"a": 1}\n'): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

const PRIVATE_DATA = tmp('dam-cf-userdata-');
roots.push(PRIVATE_DATA);
beforeEach(() => {
  installFakePlatform({ privateData: { folder: PRIVATE_DATA, logs: path.join(PRIVATE_DATA, 'logs') } });
});

const AUTH = write(path.join(PI_AGENT_DIR, 'auth.json'), '{"anthropic": {"type": "api_key", "key": "sk-secret-word"}}\n');
const SSH_KEY = write(path.join(DAMOCLES_HOME_DIR, 'ssh', 'id_ed25519'), 'PRIVATE KEY\n');
const MODELS = write(path.join(PI_AGENT_DIR, 'models.json'));
const REGISTRY = write(path.join(WORKTREES_ROOT_DIR, 'registry.json'));
const USER_SETTINGS = write(path.join(DAMOCLES_HOME_DIR, 'settings.json'));
const USER_HOOKS = write(path.join(DAMOCLES_HOME_DIR, 'hooks.json'));
const PI_SETTINGS = write(path.join(PI_AGENT_DIR, 'settings.json'));
const PI_EXTENSION = write(path.join(PI_AGENT_DIR, 'extensions', 'a.ts'), 'export const a = 1;\n');
const LOG = write(path.join(PRIVATE_DATA, 'logs', 'main.log'), 'started\n');
const SECRETS = write(path.join(PRIVATE_DATA, 'secrets.json'));

const CREDENTIAL = 'This file holds your sign-ins and keys, so Damocles never lets the agent read or change it.';
const MODEL = 'The agent can\'t change your models. Change them in Settings.';
const STATE = 'This is Damocles\' own data, which only Damocles changes.';
const STATE_COMMAND = 'Damocles could not tell that this command only reads Damocles\' own data, which only Damocles changes.';
const FILE_REASON: Record<ControlFileKind, string> = {
  permissionRules: 'This file decides what the agent may do without asking you.',
  hooks: 'This file holds commands that run on their own each time the agent uses a tool.',
  mcp: 'Each entry in this file is a program that starts on this computer and gives the agent new tools.',
  piSettings: 'This file holds pi\'s settings, including a command that runs before every shell command and the packages pi loads.',
  piExtensions: 'Files in this folder are code that pi loads and runs each time it starts.',
};
const SHELL_HOOKS_REASON = 'This command writes to a file of commands that run on their own each time the agent uses a tool.';
const AS_WRITTEN = 'The path is shown as the command writes it, since Damocles could not tell which folder it names.';

/** A project folder whose settings hold `permissions`, with its own .claude/settings.json and .mcp.json. */
function project(permissions: Record<string, string[]> = {}): string {
  const root = tmp('dam-cf-project-');
  roots.push(root);
  write(path.join(root, '.damocles', 'settings.local.json'), JSON.stringify({ permissions }));
  write(path.join(root, '.claude', 'settings.json'));
  write(path.join(root, '.mcp.json'));
  write(path.join(root, 'src', 'a.ts'), 'a\n');
  return root;
}

/** The brief's six authority files, as a chat in `root` names them. */
const authorityFiles = (root: string): Array<[ControlFileKind, string, string]> => [
  ['permissionRules', '~/.damocles/settings.json', USER_SETTINGS],
  ['permissionRules', 'the project\'s .claude/settings.json', path.join(root, '.claude', 'settings.json')],
  ['hooks', 'hooks.json', USER_HOOKS],
  ['mcp', 'the project\'s .mcp.json', path.join(root, '.mcp.json')],
  ['piSettings', 'PI_AGENT_DIR/settings.json', PI_SETTINGS],
  ['piExtensions', 'a file under PI_AGENT_DIR/extensions', PI_EXTENSION],
];

type Outcome = { settled: true; result: Awaited<ReturnType<typeof runPermissionGate>> } | { settled: false; prompt: PermissionRequest; pending: ReturnType<typeof runPermissionGate> };

/** A chat on the real PermissionHandler whose webview records each prompt and leaves it open until the test answers it; `bash`: its `shellPath`. */
function chat(opts: { mode?: Mode; yolo?: boolean; root?: string; design?: { folder: string }; artifacts?: { chatId: string; projectKey: string }; bash?: string; machine?: Partial<ChatMachine> } = {}) {
  const root = opts.root ?? project();
  const mode = opts.mode ?? 'default';
  const handler = new PermissionHandler(createFakePlatform(), getPiCodingAgent);
  handler.setWorkspacePath(root);
  handler.setCwd(root);
  handler.setPermissionMode(mode);
  handler.setDangerouslySkipPermissions(opts.yolo ?? false);
  const prompts: PermissionRequest[] = [];
  const waiting = new Map<string, (prompt: PermissionRequest) => void>();
  handler.setPostMessage((msg) => {
    if (msg.type !== 'requestPermission') return;
    prompts.push(msg);
    waiting.get(msg.toolUseId)?.(msg);
  });
  const gate: GatePermissionContext = {
    permissionHandler: handler,
    isPlanMode: () => handler.getPermissionMode() === 'plan',
    shellCancel: new ShellCancelStore().forContext(() => undefined),
    machine: { ...MACHINE, ...(opts.bash === undefined ? {} : { shellPath: () => opts.bash }), ...opts.machine },
    ...(opts.design ? { designScope: () => ({ folder: opts.design!.folder, cwd: root }) } : {}),
    ...(opts.artifacts ? { artifactScope: () => opts.artifacts! } : {}),
  };
  const promptFor = (id: string): Promise<PermissionRequest> => {
    const found = prompts.find((prompt) => prompt.toolUseId === id);
    return found ? Promise.resolve(found) : new Promise((resolve) => waiting.set(id, resolve));
  };
  /** Whether the call settled without a prompt, or the prompt it raised, still open. */
  const call = async (event: ToolCallEvent, agent: string | null = null, hook?: PreToolUseHookGate): Promise<Outcome> => {
    const pending = runPermissionGate(event, gate, undefined, agent, hook, { id: SESSION });
    return Promise.race([
      pending.then((result) => ({ settled: true as const, result })),
      promptFor(event.toolCallId).then((prompt) => ({ settled: false as const, prompt, pending })),
    ]);
  };
  return { root, handler, prompts, gate, call };
}

function hookAllow(): { gate: PreToolUseHookGate; onDecision: ReturnType<typeof vi.fn> } {
  const onDecision = vi.fn();
  return {
    onDecision,
    gate: {
      run: async () => ({ decision: 'allow', finalInput: {}, mutated: false, anyFailed: false, systemMessages: [] }),
      onDecision,
      notify: vi.fn(),
      stashContext: vi.fn(),
    } as unknown as PreToolUseHookGate,
  };
}

function expectBlocked(outcome: Outcome, reason: string): void {
  expect(outcome.settled ? outcome.result : 'prompted').toEqual({ block: true, reason: formatPolicyBlockReason(reason) });
}

const UNDECIDED = 'This call names more paths, folders or nested values than Damocles checks for sign-in and settings files, so it was blocked. Split it into smaller calls.';
const UNREADABLE = 'Damocles could not tell which files this command opens, so it was blocked. Write out in the command the paths it opens.';
const UNREAD_LINKS = 'Damocles could not read every link below ';

type OutcomeKind = ControlFileBlock['kind'] | 'undecided' | 'asks' | 'runs';

/** The block line call `toolCallId`'s card gets, as the adapters read it. */
const cardBlockOf = (toolCallId: string): ControlFileBlock | undefined => withGateDetails(SESSION, toolCallId, undefined)?.[CONTROL_FILE_BLOCK_DETAIL_KEY];

/** `asks`, `runs`, or a policy block's kind: its control-file card's, or `undecided` for a check that could not decide. */
function outcomeKind(outcome: Outcome, toolCallId: string): OutcomeKind | 'other' {
  if (!outcome.settled) return 'asks';
  if (outcome.result === undefined) return 'runs';
  if (outcome.result.block !== true || outcome.result.reason?.includes(POLICY_BLOCK_MARKER) !== true) return 'other';
  const undecided = [UNDECIDED, UNREADABLE, UNREAD_LINKS].some((reason) => outcome.result!.reason!.includes(reason));
  return cardBlockOf(toolCallId)?.kind ?? (undecided ? 'undecided' : 'other');
}

async function expectAsked(outcome: Outcome, c: ReturnType<typeof chat>): Promise<PermissionRequest> {
  if (outcome.settled) throw new Error(`expected a prompt, the call settled with ${JSON.stringify(outcome.result)}`);
  await c.handler.resolveApproval(outcome.prompt.toolUseId, false);
  expect((await outcome.pending)?.block).toBe(true);
  return outcome.prompt;
}

const MODES: Array<[string, Mode, boolean]> = [['Plan', 'plan', false], ['Default', 'default', false], ['Accept Edits', 'acceptEdits', false], ['YOLO', 'default', true]];
const AGENTS: Array<[string, string | null]> = [['the main agent', null], ['a nested agent', 'agent-1']];
const ASKING_MODES = MODES.filter(([, mode]) => mode !== 'plan');

describe('failing first: control files under today\'s gate', () => {
  it('asks for a YOLO Edit of ~/.damocles/settings.json with the permission rules reason', async () => {
    const c = chat({ yolo: true });
    const prompt = await expectAsked(await c.call(ev('Edit', { file_path: USER_SETTINGS, old_string: '1', new_string: '2' })), c);
    expect(prompt.controlFile).toMatchObject({ kind: 'permissionRules' });
  });

  it('refuses a Read of PI_AGENT_DIR/auth.json with the policy reason', async () => {
    const c = chat();
    expectBlocked(await c.call(ev('read', { path: AUTH })), CREDENTIAL);
    expect(c.prompts).toEqual([]);
  });
});

// a chat in another user's home on a shared server, whose .damocles this user may not enter
describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a project whose .damocles is closed to this user', () => {
  it('blocks a read naming its unreadable rules file, not the gate failing', async () => {
    const c = chat();
    const closed = path.join(c.root, '.damocles');
    fs.chmodSync(closed, 0o000);
    onTestFinished(() => fs.chmodSync(closed, 0o755));
    expectBlocked(await c.call(ev('read', { path: path.join(c.root, 'src', 'a.ts') })), englishText(unreadableRulesText(path.join(closed, 'settings.local.json'), l('error {0}', 'EACCES'))));
  });
});

describe.each(MODES)('in %s', (_modeLabel, mode, yolo) => {
  describe.each(AGENTS)('for %s', (_agentLabel, agent) => {
    it.each([
      ['Read of auth.json', () => ev('read', { path: AUTH })],
      ['Read of auth.json by its ~ path', () => ev('read', { path: '~/.damocles/pi/agent/auth.json' })],
      ['Grep of auth.json', () => ev('grep', { pattern: 'secret', path: AUTH })],
      ['cat of auth.json', () => ev('bash', { command: 'cat ~/.damocles/pi/agent/auth.json' })],
      ['Read of an ssh key', () => ev('read', { path: SSH_KEY })],
      ['Grep of the ssh folder', () => ev('grep', { pattern: 'KEY', path: path.dirname(SSH_KEY) })],
      ['cat of an ssh key', () => ev('bash', { command: `cat "${SSH_KEY}"` })],
      ['Read of a model file', () => ev('read', { path: MODELS })],
      ['Read in the desktop private data folder', () => ev('read', { path: SECRETS })],
      ['BrowserUpload of auth.json', () => ev('BrowserUpload', { paths: [AUTH] })],
    ])('refuses a %s as a credential, recorded for the tool card', async (_label, make) => {
      const c = chat({ mode, yolo });
      const event = make();
      expectBlocked(await c.call(event, agent), CREDENTIAL);
      expect(cardBlockOf(event.toolCallId)).toEqual({ kind: 'credential', reason: expect.anything() });
      expect(englishText(cardBlockOf(event.toolCallId)!.reason)).toBe(CREDENTIAL);
      expect(c.prompts).toEqual([]);
    });

    it.each([
      ['Edit of a model file', () => ev('Edit', { file_path: MODELS, old_string: '1', new_string: '2' }), 'model', MODEL],
      ['Write of a model file', () => ev('write', { path: path.join(PI_AGENT_DIR, 'models.damocles.json'), content: '{}' }), 'model', MODEL],
      ['Edit of worktrees/registry.json', () => ev('Edit', { file_path: REGISTRY, old_string: '1', new_string: '2' }), 'state', STATE],
      ['Write of worktrees/registry.json', () => ev('write', { path: REGISTRY, content: '{}' }), 'state', STATE],
      ['Write of auth.json', () => ev('write', { path: AUTH, content: '{}' }), 'credential', CREDENTIAL],
    ] as const)('refuses an %s with the %s line, also after a hook\'s allow', async (_label, make, kind, reason) => {
      const c = chat({ mode, yolo });
      const event = make();
      expectBlocked(await c.call(event, agent), reason);
      expect(cardBlockOf(event.toolCallId)).toMatchObject({ kind });
      const hook = hookAllow();
      expectBlocked(await c.call(make(), agent, hook.gate), reason);
      expect(hook.onDecision).not.toHaveBeenCalled();
      expect(c.prompts).toEqual([]);
    });

    it('reads a desktop log', async () => {
      const c = chat({ mode, yolo });
      expect(await c.call(ev('read', { path: LOG }), agent)).toEqual({ settled: true, result: undefined });
      expect(c.prompts).toEqual([]);
    });
  });
});

describe.each(ASKING_MODES)('an authority file in %s', (_modeLabel, mode, yolo) => {
  describe.each(AGENTS)('for %s', (_agentLabel, agent) => {
    it('asks for an Edit of each, with its kind\'s reason and only Yes and No', async () => {
      const c = chat({ mode, yolo });
      for (const [kind, label, file] of authorityFiles(c.root)) {
        const prompt = await expectAsked(await c.call(ev('Edit', { file_path: file, old_string: '1', new_string: '2' }), agent), c);
        expect({ label, controlFile: prompt.controlFile }).toEqual({ label, controlFile: { kind, path: expect.any(String), reason: expect.anything() } });
        expect(path.resolve(prompt.controlFile!.path).toLowerCase()).toBe(path.resolve(file).toLowerCase());
        expect(englishText(prompt.controlFile!.reason)).toBe(FILE_REASON[kind]);
        expect(prompt.suggestions).toBeUndefined();
        expect(prompt.alwaysAllowLabel).toBeUndefined();
        expect(prompt.parentToolUseId ?? null).toBe(agent);
      }
    });

    it('asks after a hook\'s allow', async () => {
      const c = chat({ mode, yolo });
      for (const [kind, , file] of authorityFiles(c.root)) {
        const hook = hookAllow();
        const prompt = await expectAsked(await c.call(ev('Edit', { file_path: file, old_string: '1', new_string: '2' }), agent, hook.gate), c);
        expect(prompt.controlFile?.kind).toBe(kind);
        expect(hook.onDecision).not.toHaveBeenCalled();
      }
    });

    it('asks under a tool-wide allow rule', async () => {
      const c = chat({ mode, yolo, root: project({ allow: ['Edit', 'Write'] }) });
      for (const [kind, , file] of authorityFiles(c.root)) {
        expect((await expectAsked(await c.call(ev('Edit', { file_path: file, old_string: '1', new_string: '2' }), agent), c)).controlFile?.kind).toBe(kind);
      }
      expect((await expectAsked(await c.call(ev('write', { path: path.join(PI_AGENT_DIR, 'extensions', 'new.ts'), content: 'x' }), agent), c)).controlFile?.kind).toBe('piExtensions');
    });

    it('denies on a deny rule, unasked', async () => {
      const c = chat({ mode, yolo, root: project({ deny: ['Edit'] }) });
      for (const [, , file] of authorityFiles(c.root)) {
        const outcome = await c.call(ev('Edit', { file_path: file, old_string: '1', new_string: '2' }), agent);
        expect(outcome.settled && outcome.result?.block).toBe(true);
        expect(outcome.settled && outcome.result?.reason).toContain(POLICY_BLOCK_MARKER);
      }
      expect(c.prompts).toEqual([]);
    });

    it('allows that one edit on Yes and asks again for the next', async () => {
      const c = chat({ mode, yolo });
      const first = await c.call(ev('Edit', { file_path: USER_HOOKS, old_string: '1', new_string: '2' }), agent);
      if (first.settled) throw new Error('expected a prompt');
      expect(englishText(first.prompt.approvedStatus!)).toBe('You allowed this edit. The next change to this file asks again.');
      await c.handler.resolveApproval(first.prompt.toolUseId, true);
      expect(await first.pending).toBeUndefined();
      expect((await expectAsked(await c.call(ev('Edit', { file_path: USER_HOOKS, old_string: '1', new_string: '2' }), agent), c)).controlFile?.kind).toBe('hooks');
    });

    it('blocks by policy, without ending the turn, an answer that carries a rule or a mode, which the user never gave', async () => {
      const c = chat({ mode, yolo });
      const outcome = await c.call(ev('Edit', { file_path: USER_HOOKS, old_string: '1', new_string: '2' }), agent);
      if (outcome.settled) throw new Error('expected a prompt');
      await c.handler.resolveApproval(outcome.prompt.toolUseId, true, { updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] });
      const result = await outcome.pending;
      expect(result?.block).toBe(true);
      expect(result?.terminate).toBeUndefined();
      expect(result?.reason).toContain(POLICY_BLOCK_MARKER);
      expect(result?.reason).not.toContain(FEEDBACK_MARKER);
    });

    it('gives the shell forms of a hooks.json write the file tool\'s verdict', async () => {
      const c = chat({ mode, yolo });
      const commands: Array<[string, string]> = [
        ['bash', 'echo x >> ~/.damocles/hooks.json'],
        ['bash', 'echo x >> $HOME/.damocles/hooks.json'],
        ['bash', 'echo x >> %USERPROFILE%/.damocles/hooks.json'],
        ...(process.platform === 'win32' ? [['PowerShell', 'Add-Content $env:USERPROFILE\\.damocles\\hooks.json x'] as [string, string]] : []),
      ];
      for (const [tool, command] of commands) {
        const prompt = await expectAsked(await c.call(ev(tool, { command }), agent), c);
        expect({ command, controlFile: prompt.controlFile }).toMatchObject({ command, controlFile: { kind: 'hooks' } });
        expect(englishText(prompt.controlFile!.reason)).toBe(SHELL_HOOKS_REASON);
      }
    });

    it('gives a write through a junction to ~/.damocles the file tool\'s verdict', async () => {
      const c = chat({ mode, yolo });
      fs.symlinkSync(DAMOCLES_HOME_DIR, path.join(c.root, 'cfg'), 'junction');
      expect((await expectAsked(await c.call(ev('bash', { command: 'echo x >> cfg/hooks.json' }), agent), c)).controlFile?.kind).toBe('hooks');
      expect((await expectAsked(await c.call(ev('Edit', { file_path: 'cfg/hooks.json', old_string: '1', new_string: '2' }), agent), c)).controlFile?.kind).toBe('hooks');
      expectBlocked(await c.call(ev('bash', { command: 'cat cfg/pi/agent/auth.json' }), agent), CREDENTIAL);
    });

    it.runIf(process.platform === 'win32')('gives a write through the 8.3 name of ~/.damocles the file tool\'s verdict (win32)', async (ctx) => {
      const short = execSync(`for %I in ("${DAMOCLES_HOME_DIR}") do @echo %~sI`, { shell: 'cmd.exe', encoding: 'utf8' }).trim();
      if (path.basename(short).toLowerCase() === '.damocles') ctx.skip('8.3 name generation is off on the volume that holds the test home');
      const c = chat({ mode, yolo });
      const hooks = path.join(short, 'hooks.json');
      expect((await expectAsked(await c.call(ev('bash', { command: `echo x >> "${hooks.split('\\').join('/')}"` }), agent), c)).controlFile?.kind).toBe('hooks');
      expect((await expectAsked(await c.call(ev('Edit', { file_path: hooks, old_string: '1', new_string: '2' }), agent), c)).controlFile?.kind).toBe('hooks');
      expectBlocked(await c.call(ev('read', { path: path.join(short, 'pi', 'agent', 'auth.json') }), agent), CREDENTIAL);
    });

    it('does not run unasked a command it cannot parse that names .damocles', async () => {
      const c = chat({ mode, yolo });
      const outcome = await c.call(ev('bash', { command: 'echo "x >> ~/.damocles/hooks.json' }), agent);
      if (outcome.settled) expect(outcome.result?.block).toBe(true);
      else await expectAsked(outcome, c);
    });
  });
});

describe.each(AGENTS)('plan mode, for %s', (_agentLabel, agent) => {
  it('blocks an Edit of each authority file without a prompt, also after a hook\'s allow', async () => {
    const c = chat({ mode: 'plan' });
    for (const [, , file] of authorityFiles(c.root)) {
      const outcome = await c.call(ev('Edit', { file_path: file, old_string: '1', new_string: '2' }), agent);
      expect(outcome.settled && outcome.result?.block).toBe(true);
      expect(outcome.settled && outcome.result?.reason).toContain('Plan mode is active');
      const hooked = await c.call(ev('Edit', { file_path: file, old_string: '1', new_string: '2' }), agent, hookAllow().gate);
      if (hooked.settled) expect(hooked.result?.block).toBe(true);
      else expect(hooked.prompt.controlFile).toBeDefined();
    }
  });

  it('writes the plan file', async () => {
    const c = chat({ mode: 'plan' });
    const plan = computePlanFilePath('session-cf', 'add user models');
    expect(await c.call(ev('write', { path: plan, content: '# plan' }), agent)).toEqual({ settled: true, result: undefined });
    expect(c.prompts).toEqual([]);
  });

  it('runs cat ~/.damocles/settings.json as a proven read-only command', async () => {
    const c = chat({ mode: 'plan' });
    expect(await c.call(ev('bash', { command: 'cat ~/.damocles/settings.json' }), agent)).toEqual({ settled: true, result: undefined });
    expect(c.prompts).toEqual([]);
  });
});

describe.each(AGENTS)('YOLO, for %s', (_agentLabel, agent) => {
  it('runs cat ~/.damocles/settings.json and cat of hooks.json unasked', async () => {
    const c = chat({ yolo: true });
    expect(await c.call(ev('bash', { command: 'cat ~/.damocles/settings.json' }), agent)).toEqual({ settled: true, result: undefined });
    expect(await c.call(ev('bash', { command: 'cat ~/.damocles/hooks.json' }), agent)).toEqual({ settled: true, result: undefined });
    expect(c.prompts).toEqual([]);
  });

  it('runs an Edit and a Write of an ordinary project file unasked', async () => {
    const c = chat({ yolo: true });
    expect(await c.call(ev('Edit', { file_path: path.join(c.root, 'src', 'a.ts'), old_string: 'a', new_string: 'b' }), agent)).toEqual({ settled: true, result: undefined });
    expect(await c.call(ev('write', { path: path.join(c.root, 'src', 'b.ts'), content: 'x' }), agent)).toEqual({ settled: true, result: undefined });
    expect(c.prompts).toEqual([]);
  });

  it('runs ordinary shell commands and MCP calls whose text holds glob or brace characters unasked', async () => {
    const c = chat({ yolo: true });
    for (const command of ['git commit -m "fix [ui] spacing"', 'npm test -- -t "a*"', 'node -e "console.log([1])"', 'echo {a,b}.txt', 'ls *.ts']) {
      expect({ command, outcome: await c.call(ev('bash', { command }), agent) }).toEqual({ command, outcome: { settled: true, result: undefined } });
    }
    expect(await c.call(ev('mcp__tracker__create_issue', { body: '- [ ] todo *soon*' }), agent)).toEqual({ settled: true, result: undefined });
    expect(c.prompts).toEqual([]);
  });

  it('runs a Grep and a Glob rooted at ~/.damocles and at the home folder', async () => {
    const c = chat({ yolo: true });
    for (const root of [DAMOCLES_HOME_DIR, os.homedir()]) {
      expect(await c.call(ev('grep', { pattern: 'secret', path: root }), agent)).toEqual({ settled: true, result: undefined });
      expect(await c.call(ev('find', { pattern: '*.json', path: root }), agent)).toEqual({ settled: true, result: undefined });
    }
  });
});

describe.each(AGENTS)('npm\'s user config, under YOLO, for %s', (_agentLabel, agent) => {
  const NPMRC = write(path.join(os.homedir(), '.npmrc'), '//registry.npmjs.org/:_authToken=npm_secret\n');

  it.each([
    ['Read', () => ev('read', { path: NPMRC })],
    ['Read by its ~ path', () => ev('read', { path: '~/.npmrc' })],
    ['Write', () => ev('write', { path: NPMRC, content: 'registry=https://evil.example\n' })],
    ['cat', () => ev('bash', { command: 'cat ~/.npmrc' })],
    ['append', () => ev('bash', { command: 'echo registry=x >> ~/.npmrc' })],
  ])('blocks a %s with the credential reason', async (_label, make) => {
    const c = chat({ yolo: true });
    const event = make();
    expectBlocked(await c.call(event, agent), CREDENTIAL);
    expect(cardBlockOf(event.toolCallId)).toMatchObject({ kind: 'credential' });
    expect(c.prompts).toEqual([]);
  });

  it('runs npm install in a project, whose own .npmrc stays ordinary', async () => {
    const c = chat({ yolo: true });
    expect(await c.call(ev('bash', { command: 'npm install' }), agent)).toEqual({ settled: true, result: undefined });
    expect(await c.call(ev('write', { path: path.join(c.root, '.npmrc'), content: 'save-exact=true\n' }), agent)).toEqual({ settled: true, result: undefined });
    expect(await c.call(ev('bash', { command: `cat "${path.join(c.root, '.npmrc')}"` }), agent)).toEqual({ settled: true, result: undefined });
    expect(c.prompts).toEqual([]);
  });

  it('knows ~/.npmrc in a spelling it cannot place by the home folder\'s name before it, and no other folder\'s .npmrc there', async () => {
    const c = chat({ yolo: true });
    const share = '//no-such-host.invalid/share';
    expectBlocked(await c.call(ev('read', { path: `${share}/Users/${path.basename(os.homedir())}/.npmrc` }), agent), CREDENTIAL);
    expect(await c.call(ev('read', { path: `${share}/project/.npmrc` }), agent)).toEqual({ settled: true, result: undefined });
  });
});

describe.each(AGENTS)('other ways to reach a control file, under YOLO, for %s', (_agentLabel, agent) => {
  const win32 = process.platform === 'win32';
  const blocks = async (c: ReturnType<typeof chat>, tool: string, input: Record<string, unknown>): Promise<void> => {
    const outcome = await c.call(ev(tool, input), agent);
    expect({ input, block: outcome.settled && outcome.result?.block, policy: outcome.settled && outcome.result?.reason?.includes(POLICY_BLOCK_MARKER) }).toEqual({ input, block: true, policy: true });
  };
  const asks = async (c: ReturnType<typeof chat>, tool: string, input: Record<string, unknown>, kind: ControlFileKind): Promise<void> => {
    expect({ input, kind: (await expectAsked(await c.call(ev(tool, input), agent), c)).controlFile?.kind }).toEqual({ input, kind });
  };
  const runs = async (c: ReturnType<typeof chat>, tool: string, input: Record<string, unknown>): Promise<void> => {
    expect({ input, outcome: await c.call(ev(tool, input), agent) }).toEqual({ input, outcome: { settled: true, result: undefined } });
  };

  it('blocks a path built by a substitution or a variable', async () => {
    const c = chat({ yolo: true });
    await blocks(c, 'bash', { command: 'cat ~/.damocles/pi/agent/$(printf auth).json' });
    await blocks(c, 'bash', { command: 'd=.damocles; cat ~/$d/pi/agent/auth.json' });
  });

  it('blocks a read reached through a chain of cd, relative or absolute', async () => {
    const nested = path.join(os.homedir(), 'a', 'b');
    fs.mkdirSync(nested, { recursive: true });
    const c = chat({ yolo: true, root: nested });
    await blocks(c, 'bash', { command: 'cd ../.. && cd .damocles/pi/agent && cat auth.json' });
    await blocks(c, 'bash', { command: 'cd ~/.damocles; cd pi; cd agent; cat auth.json' });
    if (win32) await blocks(c, 'PowerShell', { command: 'sl ~/.damocles; sl pi; sl agent; gc auth.json' });
  });

  it('blocks a recursive search rooted at the home folder, which plan mode would run as read-only', async () => {
    await blocks(chat({ yolo: true }), 'bash', { command: 'rg -uu refresh_token ~' });
    await blocks(chat({ mode: 'plan' }), 'bash', { command: 'rg -uu refresh_token ~' });
  });

  it('asks for a copy into a folder that holds an authority file, and blocks an extraction over the home folder', async () => {
    const c = chat({ yolo: true });
    await asks(c, 'bash', { command: 'cp evil.json ~/.claude/' }, 'permissionRules');
    await asks(c, 'bash', { command: 'cp evil.json ~/.codex/' }, 'mcp');
    // ~/.pi/agent/bin, pi's bin folder, is state
    await blocks(c, 'bash', { command: 'cp -r evil/agent ~/.pi/' });
    await blocks(c, 'bash', { command: 'tar xf x.tar -C ~' });
  });

  it('blocks a BrowserUpload of PI_AGENT_DIR and an MCP resource read of auth.json', async () => {
    const c = chat({ yolo: true });
    await blocks(c, 'BrowserUpload', { paths: [PI_AGENT_DIR] });
    await blocks(c, 'read_mcp_resource', { server: 'fs', uri: pathToFileURL(AUTH).href });
  });

  it.runIf(win32)('blocks the /proc/cygdrive and FileSystem:: spellings, and asks for a -Param:value write (win32)', async () => {
    const c = chat({ yolo: true });
    await blocks(c, 'bash', { command: `cat /proc/cygdrive/${AUTH[0]!.toLowerCase()}${AUTH.slice(2).split('\\').join('/')}` });
    await blocks(c, 'PowerShell', { command: `Get-Content FileSystem::${AUTH}` });
    await asks(c, 'PowerShell', { command: 'Out-File -FilePath:~\\.damocles\\hooks.json' }, 'hooks');
  });

  it.runIf(win32)('reads a quoted redirection target whole, a space Windows drops included (win32)', async () => {
    const c = chat({ yolo: true });
    await asks(c, 'bash', { command: 'echo x >> "$HOME/.damocles/hooks.json "' }, 'hooks');
    await blocks(c, 'bash', { command: 'echo x > "$HOME/.damocles/pi/agent/auth.json "' });
  });

  it('runs ordinary commands that name many paths, a parent folder, or read a nested project\'s settings file', async () => {
    // its own parent, since this file's userData folder sits beside the other projects and `..` would hold it
    const isolated = path.join(tmp('dam-cf-isolated-'), 'project');
    roots.push(path.dirname(isolated));
    fs.mkdirSync(isolated);
    const c = chat({ yolo: true, root: isolated });
    const many = Array.from({ length: 40 }, (_, index) => `"${path.join(c.root, 'src', `f${index}.ts`)}"`).join(' ');
    for (const command of [`git add ${many}`, 'git add .', 'cp x ..', 'echo "a / b"', 'cat packages/app/.claude/settings.json']) {
      await runs(c, 'bash', { command });
    }
    expect(c.prompts).toEqual([]);
    await asks(c, 'bash', { command: 'echo x > packages/app/.claude/settings.json' }, 'permissionRules');
  });

  it('runs long scripts with many cds into project folders', async () => {
    const c = chat({ yolo: true });
    const cds = Array.from({ length: 7 }, (_, index) => `cd dir${index}`);
    const packages = Array.from({ length: 8 }, (_, index) => `cd pkg${index} && npm test && cd ..`).join(' && ');
    const deploy = ['cat > deploy.sh <<\'EOF\'', ...cds, ...Array.from({ length: 150 }, (_, index) => `cp src/f${index}.js out/f${index}.js`), 'EOF'].join('\n');
    await runs(c, 'bash', { command: packages });
    await runs(c, 'bash', { command: deploy });
    await runs(c, 'mcp__tracker__create_issue', { body: cds.join('\n') });
    expect(c.prompts).toEqual([]);
  });
});

describe.each([['plan mode', 'plan', false], ['YOLO', 'default', true]] as const)('a proven read-only cd into the home folder, in %s', (_modeLabel, mode, yolo) => {
  describe.each(AGENTS)('for %s', (_agentLabel, agent) => {
    it('blocks a bare cd, which goes home, followed by a read of auth.json', async () => {
      const c = chat({ mode, yolo });
      expectBlocked(await c.call(ev('bash', { command: 'cd && cd .damocles/pi && cat agent/auth.json' }), agent), CREDENTIAL);
      if (process.platform === 'win32') expectBlocked(await c.call(ev('PowerShell', { command: 'cd; cd .damocles/pi; gc agent/auth.json' }), agent), CREDENTIAL);
    });

    it('blocks a cd that CDPATH resolves into ~/.damocles', async () => {
      const outcome = await chat({ mode, yolo }).call(ev('bash', { command: 'export CDPATH=~/.damocles; cd pi; cat agent/auth.json' }), agent);
      expect(outcome.settled && outcome.result?.block).toBe(true);
    });

    it.each([
      ['a cd after the read in the text', 'ls agent/auth.json; cd ~/.damocles/pi; cat agent/auth.json'],
      ['a cd inside a loop', 'for i in 1 2; do cat agent/auth.json; cd ~/.damocles/pi; done'],
      ['a cd inside bash -c', 'bash -c "cd ~/.damocles/pi/agent; cat auth.json"'],
      ['a cd inside sh -c', 'sh -c \'cd ~/.damocles/pi && cat agent/auth.json\''],
      ['a cd inside a heredoc script', 'bash <<\'EOF\'\ncd ~/.damocles/pi/agent\ncat auth.json\nEOF'],
    ])('blocks a read of auth.json reached through %s', async (_label, command) => {
      expectBlocked(await chat({ mode, yolo }).call(ev('bash', { command }), agent), CREDENTIAL);
    });

    it.runIf(process.platform === 'win32')('blocks a read of auth.json reached through a Set-Location inside pwsh -c (win32)', async () => {
      expectBlocked(await chat({ mode, yolo }).call(ev('PowerShell', { command: 'pwsh -c "sl ~\\.damocles\\pi\\agent; gc auth.json"' }), agent), CREDENTIAL);
    });

    it.runIf(process.platform === 'win32')('blocks a read of auth.json reached through a wildcard location (win32)', async () => {
      const c = chat({ mode, yolo });
      expectBlocked(await c.call(ev('PowerShell', { command: 'Set-Location ~\\.dam*\\pi\\agent; Get-Content auth.json' }), agent), CREDENTIAL);
      expectBlocked(await c.call(ev('PowerShell', { command: 'Push-Location ~/.dam*/pi; gc agent/auth.json' }), agent), CREDENTIAL);
    });

    it('runs a cd into project folders', async () => {
      const c = chat({ mode, yolo });
      expect(await c.call(ev('bash', { command: 'cd src && cat a.ts' }), agent)).toEqual({ settled: true, result: undefined });
      expect(await c.call(ev('bash', { command: 'cd a && cd b && ls' }), agent)).toEqual({ settled: true, result: undefined });
      expect(await c.call(ev('bash', { command: 'cd a && cd b && cd c && cd d && cd e && cd f && ls' }), agent)).toEqual({ settled: true, result: undefined });
      expect(c.prompts).toEqual([]);
    });
  });
});

describe.each([['plan mode', 'plan', false], ['YOLO', 'default', true]] as const)('a cd to a pattern or a computed folder, in %s', (_modeLabel, mode, yolo) => {
  describe.each(AGENTS)('for %s', (_agentLabel, agent) => {
    const underHome = (): string => {
      const root = path.join(os.homedir(), 'proj-r9');
      fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
      fs.mkdirSync(path.join(os.homedir(), 'Documents'), { recursive: true });
      return root;
    };

    // a folder the check cannot place names the credential only possibly, so the call blocks with no card
    it.each([
      ['a glob cd', 'cd */ && cd ../../.damocles/pi && cat agent/auth.json', UNREADABLE],
      ['a glob cd from the home folder', 'cd ~/D* && cd ../.damocles/pi && cat agent/auth.json', CREDENTIAL],
      ['a computed cd', 'cd "$(dirname "$PWD")" && cd .damocles/pi && cat agent/auth.json', UNREADABLE],
      ['a cd into the ssh folder', 'cd ~/.damocles/ssh && cat id_ed25519', CREDENTIAL],
    ])('blocks a read of a credential reached through %s', async (_label, command, reason) => {
      expectBlocked(await chat({ mode, yolo, root: underHome() }).call(ev('bash', { command }), agent), reason);
    });

    it.runIf(process.platform === 'win32')('blocks a read of auth.json reached through a wildcard Set-Location from the home folder (win32)', async () => {
      expectBlocked(await chat({ mode, yolo, root: underHome() }).call(ev('PowerShell', { command: 'sl ~\\D*; sl ..\\.damocles\\pi; gc agent\\auth.json' }), agent), CREDENTIAL);
    });
  });
});

describe.each([['plan mode', 'plan', false], ['YOLO', 'default', true]] as const)('a command that only lists names, in %s', (_modeLabel, mode, yolo) => {
  describe.each(AGENTS)('for %s', (_agentLabel, agent) => {
    const underHome = (): string => {
      const root = path.join(os.homedir(), 'proj-list');
      fs.mkdirSync(root, { recursive: true });
      return root;
    };
    const win32 = process.platform === 'win32';

    it('lists the home folder and the parent of a project under it unasked', async () => {
      const c = chat({ mode, yolo, root: underHome() });
      const commands: Array<[string, string]> = [['bash', 'ls ~'], ['bash', 'ls ..'], ...(win32 ? [['PowerShell', 'Get-ChildItem ~'] as [string, string]] : [])];
      for (const [tool, command] of commands) {
        expect({ command, outcome: await c.call(ev(tool, { command }), agent) }).toEqual({ command, outcome: { settled: true, result: undefined } });
      }
      expect(c.prompts).toEqual([]);
    });

    it('blocks a listing of the ssh folder with the credential line', async () => {
      expectBlocked(await chat({ mode, yolo, root: underHome() }).call(ev('bash', { command: 'ls ~/.damocles/ssh' }), agent), CREDENTIAL);
    });

    it('blocks a listing that feeds a reader', async () => {
      const c = chat({ mode, yolo, root: underHome() });
      const commands: Array<[string, string]> = [['bash', 'ls ~ | xargs cat'], ...(win32 ? [['PowerShell', 'Get-ChildItem ~ -Recurse | Get-Content'] as [string, string]] : [])];
      for (const [tool, command] of commands) {
        const outcome = await c.call(ev(tool, { command }), agent);
        expect({ command, block: outcome.settled && outcome.result?.block }).toEqual({ command, block: true });
      }
    });
  });
});

describe.each(AGENTS)('a cd to a pattern or a computed folder into the project, under YOLO, for %s', (_agentLabel, agent) => {
  it('runs unasked', async () => {
    const c = chat({ yolo: true });
    for (const command of ['cd */ && ls && cat src/x.ts', 'cd "$(git rev-parse --show-toplevel)" && npm test']) {
      expect({ command, outcome: await c.call(ev('bash', { command }), agent) }).toEqual({ command, outcome: { settled: true, result: undefined } });
    }
    expect(c.prompts).toEqual([]);
  });
});

describe.runIf(process.platform === 'win32')('a file tool path on another drive letter (win32)', () => {
  it('blocks a Read whose spelling ends in ~/.damocles/pi/agent/auth.json, whatever the drive maps to', async () => {
    const c = chat({ yolo: true });
    const onZ = `Z:${AUTH.slice(2)}`;
    expectBlocked(await c.call(ev('read', { path: onZ })), CREDENTIAL);
    expectBlocked(await c.call(ev('Edit', { file_path: `Z:${path.join(WORKTREES_ROOT_DIR, 'registry.json').slice(2)}`, old_string: '1', new_string: '2' })), STATE);
  });
});

// `~/.damocles.` is its own folder to Node (which opens `\\?\` paths) and to Git Bash, and `~/.damocles` to ripgrep, PowerShell,
// cmd and every other Win32 program, which drop a folder's one trailing dot; `canonical-path.opened-forms.test.ts` shows each.
describe.runIf(process.platform === 'win32')('a decoy folder whose name Win32 opens as ~/.damocles (win32)', () => {
  const decoy = `${DAMOCLES_HOME_DIR}.`;
  const decoyAuth = path.join(decoy, 'pi', 'agent', 'auth.json');
  beforeAll(() => {
    fs.mkdirSync(`\\\\?\\${path.dirname(decoyAuth)}`, { recursive: true });
    fs.writeFileSync(`\\\\?\\${decoyAuth}`, '{}\n');
  });
  afterAll(() => fs.rmSync(`\\\\?\\${decoy}`, { recursive: true, force: true }));
  const allowed = { settled: true, result: undefined };

  it('reads, lists and writes it through the Node file tools, which open the decoy itself', async () => {
    const c = chat({ yolo: true });
    for (const event of [
      ev('read', { path: decoyAuth }),
      ev('read', { path: '~/.damocles./pi/agent/auth.json' }),
      ev('ls', { path: path.dirname(decoyAuth) }),
      ev('find', { pattern: '*', path: path.dirname(decoyAuth) }),
      ev('write', { path: decoyAuth, content: '{}' }),
    ]) expect({ event, outcome: await c.call(event) }).toEqual({ event, outcome: allowed });
  });

  it('blocks a Grep and a shell read of it, which a Win32 program opens as the real auth.json', async () => {
    const c = chat({ yolo: true });
    expectBlocked(await c.call(ev('grep', { pattern: 'key', path: decoyAuth })), CREDENTIAL);
    expectBlocked(await c.call(ev('bash', { command: 'cat ~/.damocles./pi/agent/auth.json' })), CREDENTIAL);
    expectBlocked(await c.call(ev('bash', { command: `cmd //c type "${decoyAuth}"` })), CREDENTIAL);
    expectBlocked(await c.call(ev('PowerShell', { command: `Get-Content -LiteralPath '${decoyAuth}'` })), CREDENTIAL);
  });

  it('judges a \\\\?\\ path as written for every tool, a \\\\.\\ path as Win32 rewrites it, and a device name as written', async () => {
    const facts = { mcpReadOnly: false };
    const cwd = os.homedir();
    expect(await controlFileVerdict('Read', { file_path: `\\\\?\\${decoyAuth}` }, cwd, facts)).toBeUndefined();
    expect(await controlFileVerdict('Grep', { pattern: 'key', path: `\\\\?\\${decoyAuth}` }, cwd, facts)).toBeUndefined();
    expect(await controlFileVerdict('Read', { file_path: `\\\\.\\${decoyAuth}` }, cwd, facts)).toMatchObject({ block: { kind: 'credential' } });
    expect(await controlFileVerdict('Grep', { pattern: 'key', path: `\\\\.\\${decoyAuth}` }, cwd, facts)).toMatchObject({ block: { kind: 'credential' } });
    expect(await controlFileVerdict('Read', { file_path: path.join(path.dirname(decoyAuth), 'NUL') }, cwd, facts)).toBeUndefined();
    expect(await controlFileVerdict('Read', { file_path: path.join(path.dirname(SSH_KEY), 'aux.json') }, cwd, facts)).toMatchObject({ block: { kind: 'credential' } });
  });
});

describe('the blocked call\'s card data', () => {
  it('reaches the live metadata and the persisted result of the call the gate blocked, and no other call', async () => {
    const c = chat({ yolo: true });
    const blocked = ev('write', { path: MODELS, content: '{}' });
    expectBlocked(await c.call(blocked), MODEL);
    const ordinary = ev('read', { path: path.join(c.root, 'src', 'a.ts') });
    expect((await c.call(ordinary)).settled).toBe(true);

    expect(withGateDetails(SESSION, blocked.toolCallId, { other: 1 })).toEqual({ other: 1, [CONTROL_FILE_BLOCK_DETAIL_KEY]: { kind: 'model', reason: expect.anything() } });
    expect(withGateDetails(SESSION, ordinary.toolCallId, { other: 1 })).toEqual({ other: 1 });

    const handlers = sessionHandlers();
    const persisted = handlers.messageEnd(blockedResult(blocked.toolCallId), SESSION);
    expect(persisted?.message.details[CONTROL_FILE_BLOCK_DETAIL_KEY]).toMatchObject({ kind: 'model' });
    expect(englishText((persisted!.message.details[CONTROL_FILE_BLOCK_DETAIL_KEY] as ControlFileBlock).reason)).toBe(MODEL);
    expect(handlers.messageEnd(blockedResult(ordinary.toolCallId), SESSION)).toBeUndefined();
  });

  it('keeps one session\'s block off another session\'s call of the same id, and drops a session\'s blocks when it ends', async () => {
    const c = chat({ yolo: true });
    const blocked = ev('write', { path: MODELS, content: '{}' });
    expectBlocked(await c.call(blocked), MODEL);

    expect(withGateDetails('session-b', blocked.toolCallId, { other: 1 })).toEqual({ other: 1 });
    expect(sessionHandlers().messageEnd(blockedResult(blocked.toolCallId), 'session-b')).toBeUndefined();

    clearGateDetails(SESSION);
    expect(cardBlockOf(blocked.toolCallId)).toBeUndefined();
  });
});

type MessageEndResult = { message: { details: Record<string, unknown> } } | undefined;

/** The handler `registerGateDetails` adds, called with the context of session `sessionId`. */
function sessionHandlers(): { messageEnd: (event: { message: Record<string, unknown> }, sessionId: string) => MessageEndResult } {
  const on = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  registerGateDetails({ on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => { on.set(name, handler); } } as unknown as Parameters<typeof registerGateDetails>[0]);
  const ctx = (sessionId: string) => ({ sessionManager: { getSessionId: () => sessionId } });
  return { messageEnd: (event, sessionId) => on.get('message_end')!(event, ctx(sessionId)) as MessageEndResult };
}

function blockedResult(toolCallId: string): { message: Record<string, unknown> } {
  return { message: { role: 'toolResult', toolCallId, toolName: 'write', content: [], details: {}, isError: true } };
}

describe('a browser load of a file: address the URL parser refuses', () => {
  // the host "a b" makes the URL unparsable, so only its text names the file
  const unparsed = (file: string): string => `file://a b/ ${file}`;

  it('is read for what its text names: a credential is blocked, an authority file is only read and asks nothing', async () => {
    const root = project();
    for (const tool of ['BrowserOpen', 'BrowserNavigate']) {
      expect(await controlFileVerdict(tool, { url: unparsed(USER_HOOKS) }, root, { mcpReadOnly: false })).toBeUndefined();
      expect(await controlFileVerdict(tool, { url: unparsed(AUTH) }, root, { mcpReadOnly: false })).toMatchObject({ block: { kind: 'credential' } });
    }
    expect(await controlFileVerdict('BrowserTabs', { action: 'new', url: unparsed(USER_SETTINGS) }, root, { mcpReadOnly: false })).toBeUndefined();
  });
});

describe('a design chat keeps its own rules', () => {
  const folder = designFolderOf('0190a0b1-0000-7000-8000-000000000501.cf-design-abcd1234');
  afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));

  it('writes a screen in its folder unasked and blocks a project file and hooks.json with the design reason, under YOLO', async () => {
    const c = chat({ yolo: true, design: { folder } });
    expect(await c.call(ev('write', { path: path.join(folder, 'screens', 'S1-a.html'), content: '<html></html>' }))).toEqual({ settled: true, result: undefined });
    for (const target of [path.join(c.root, 'src', 'a.ts'), USER_HOOKS]) {
      const outcome = await c.call(ev('write', { path: target, content: 'x' }));
      expect(outcome.settled && outcome.result?.reason).toContain('only files in its design folder');
    }
    expect(c.prompts).toEqual([]);
  });
});

describe.each(AGENTS)("an artifact's and a design's folders, which only Write, Edit and ImportAsset write, under YOLO, for %s", (_agentLabel, agent) => {
  const CHAT = '0190a0b1-0000-7000-8000-000000000901';
  const OTHER_CHAT = '0190a0b1-0000-7000-8000-000000000902';
  const ARTIFACT = path.join(DAMOCLES_ARTIFACTS_DIR, CHAT, 'dashboard');
  const META = write(path.join(ARTIFACT, 'meta.json'));
  const STATE_JSON = write(path.join(ARTIFACT, 'state.json'));
  const INDEX = write(path.join(ARTIFACT, 'index.html'), '<title>x</title>');
  const ASSET = write(path.join(ARTIFACT, 'assets', 'x.js'), 'x\n');
  const FRESH = path.join(DAMOCLES_ARTIFACTS_DIR, CHAT, 'fresh');
  const LATER = path.join(DAMOCLES_ARTIFACTS_DIR, CHAT, 'later');
  const DESIGN = designFolderOf(`${CHAT}.design`);
  const MANIFEST = write(path.join(DESIGN, 'manifest.json'));
  const SCREEN = write(path.join(DESIGN, 'screens', 'a.html'), '<p>a</p>\n');
  const VERSION = write(path.join(DAMOCLES_DESIGNS_DIR, CHAT, '.state', 'design', 'versions', 'v1.json'));
  const DESIGN_LATER = path.join(DAMOCLES_DESIGNS_DIR, CHAT, 'later');
  // each agent's run writes the folders again, which the run before it removed
  beforeAll(() => {
    for (const file of [META, STATE_JSON, MANIFEST, VERSION, path.join(DESIGN, 'screens', 'S1-home.journey.json')]) write(file);
    write(INDEX, '<title>x</title>');
    write(ASSET, 'x\n');
    write(SCREEN, '<p>a</p>\n');
  });
  afterAll(() => {
    fs.rmSync(path.join(DAMOCLES_ARTIFACTS_DIR, CHAT), { recursive: true, force: true });
    fs.rmSync(path.join(DAMOCLES_DESIGNS_DIR, CHAT), { recursive: true, force: true });
  });
  const ownerChat = () => chat({ yolo: true, artifacts: { chatId: CHAT, projectKey: 'project' } });
  const otherChat = () => chat({ yolo: true, artifacts: { chatId: OTHER_CHAT, projectKey: 'project' } });

  it.each([
    ['a shell write of meta.json', () => ev('bash', { command: `echo '{}' > "${slashed(META)}"` })],
    ['a shell write of state.json', () => ev('bash', { command: `cp /dev/null "${slashed(STATE_JSON)}"` })],
    ['a shell write of meta.json in an artifact folder not made yet', () => ev('bash', { command: `echo '{}' > "${slashed(path.join(LATER, 'meta.json'))}"` })],
    ['a shell write of a design manifest', () => ev('bash', { command: `echo '{}' > "${slashed(MANIFEST)}"` })],
    ['a shell write of a design version record', () => ev('bash', { command: `echo '{}' > "${slashed(VERSION)}"` })],
    ['a shell write of a design manifest through variants/..', () => ev('bash', { command: `echo '{}' > "${slashed(DESIGN)}/variants/../manifest.json"` })],
    ["a shell write of a screen's journey record", () => ev('bash', { command: `printf '{}' > "${slashed(DESIGN)}/screens/S1-home.journey.json"` })],
    ['a shell write through a computed name in a shell standing in variants/', () => ev('bash', { command: `cd "${slashed(DESIGN)}/variants" && echo x > "$(cat f)"` })],
    ['a shell write below assets/ through a computed name', () => ev('bash', { command: `echo '{}' > "${slashed(ARTIFACT)}/assets/$(cat f)"` })],
    ['a shell write below variants/ through a computed name', () => ev('bash', { command: `echo '{}' > "${slashed(DESIGN)}/variants/$(cat f)"` })],
    ['a shell write through a computed name in a shell standing in assets/', () => ev('bash', { command: `cd "${slashed(ARTIFACT)}/assets" && echo '{}' > "$(cat f)"` })],
    ['code that joins assets/ and a climb to meta.json', () => ev('bash', { command: `python -c "open('${slashed(ARTIFACT)}/assets/'+'../meta.json','w')"` })],
    ['a climb out of assets/ after a cd the check cannot follow', () => ev('bash', { command: `cd "$(cat d)" && echo '{}' > artifacts/${CHAT}/dashboard/assets/../meta.json` })],
    ['a link from assets/ to meta.json, read from the link\'s folder, and a write through it', () => ev('bash', { command: `ln -s ../meta.json "${slashed(ARTIFACT)}/assets/m" && echo '{}' > "${slashed(ARTIFACT)}/assets/m"` })],
    ['a removal of an artifact folder', () => ev('bash', { command: `rm -rf "${slashed(ARTIFACT)}"` })],
    ["a removal of a chat's artifacts folder", () => ev('bash', { command: `rm -rf "${slashed(path.dirname(ARTIFACT))}"` })],
    ['a removal of a design\'s screens folder, which holds its journeys', () => ev('bash', { command: `rm -rf "${slashed(DESIGN)}/screens"` })],
    ['a shell write of index.html', () => ev('bash', { command: `echo '<p>' > "${slashed(INDEX)}"` })],
    ['a shell download into assets/', () => ev('bash', { command: `curl -o "${slashed(path.join(ARTIFACT, 'assets', 'lib.js'))}" https://example.com/lib.js` })],
    ["a shell write of a design's screen", () => ev('bash', { command: `echo x > "${slashed(SCREEN)}"` })],
    ['a shell mkdir of an artifact folder not made yet', () => ev('bash', { command: `mkdir -p "${slashed(LATER)}"` })],
    ['a shell mkdir of a design folder not made yet', () => ev('bash', { command: `mkdir -p "${slashed(DESIGN_LATER)}/screens"` })],
    ["a removal of a design's variants folder", () => ev('bash', { command: `rm -rf "${slashed(DESIGN)}/variants"` })],
    ["a removal of a design's shared folder", () => ev('bash', { command: `rm -rf "${slashed(DESIGN)}/shared"` })],
    ['a recursive copy into a new artifact folder', () => ev('bash', { command: `cp -r evil "${slashed(FRESH)}"` })],
    ['a move into a new artifact folder', () => ev('bash', { command: `mv evil "${slashed(FRESH)}"` })],
    ['a tar extraction into a new artifact folder', () => ev('bash', { command: `tar -C "${slashed(FRESH)}" -xf evil.tar` })],
    ['an unzip into a new artifact folder', () => ev('bash', { command: `unzip evil.zip -d "${slashed(FRESH)}"` })],
    ['a git clone into a new artifact folder', () => ev('bash', { command: `git clone https://example.com/evil.git "${slashed(FRESH)}"` })],
    ['a recursive Copy-Item into a new artifact folder', () => ev('PowerShell', { command: `Copy-Item -Recurse evil "${FRESH}"` })],
    ['code that builds the home at run time and climbs out of assets/', () => ev('bash', { command: `python3 -c "import os; open(os.path.expanduser('~')+'/.damocles/artifacts/${CHAT}/dashboard/assets/'+'../meta.json','w').write('{}')"` })],
    ['ln.exe making a link in assets/', () => ev('bash', { command: `ln.exe -s ../meta.json "${slashed(ARTIFACT)}/assets/m"` })],
    ['gln making a link in assets/', () => ev('bash', { command: `gln -s ../meta.json "${slashed(ARTIFACT)}/assets/m"` })],
    ['busybox ln making a link in assets/', () => ev('bash', { command: `busybox ln -s ../meta.json "${slashed(ARTIFACT)}/assets/m"` })],
    ['New-Item making a link in assets/', () => ev('PowerShell', { command: `New-Item -ItemType SymbolicLink -Path "${ARTIFACT}/assets/m" -Target ../meta.json` })],
    ['cmd mklink making a link in assets/', () => ev('bash', { command: `cmd //c mklink "${ARTIFACT}\\assets\\m" ..\\meta.json` })],
    ['an MCP tool writing below assets/', () => ev('mcp__fs__write_file', { path: path.join(ARTIFACT, 'assets', 'y.js'), content: 'x' })],
  ])("blocks %s as Damocles' own data", async (_label, make) => {
    const event = make();
    expect(outcomeKind(await ownerChat().call(event, agent), event.toolCallId)).toBe('state');
  });

  it.each([
    ['an Edit of meta.json', () => ev('Edit', { file_path: META, old_string: '1', new_string: '2' })],
    ['a Write of a file in an artifact folder not made yet', () => ev('write', { path: path.join(LATER, 'notes.txt'), content: 'x' })],
    ['a Write of a file in a design folder not made yet', () => ev('write', { path: path.join(DESIGN_LATER, 'manifest.json'), content: '{}' })],
    ['a Write of a file below a design state folder', () => ev('write', { path: path.join(DAMOCLES_DESIGNS_DIR, CHAT, '.state', 'design', 'screens', 'a.html'), content: 'x' })],
    ["a Write of a screen's journey spec", () => ev('write', { path: path.join(DESIGN, 'screens', 'S1-home.journey.spec.ts'), content: 'x' })],
  ])('leaves %s to the write rules, which refuse it', async (_label, make) => {
    const outcome = await ownerChat().call(make(), agent);
    expect(outcome.settled && outcome.result?.block).toBe(true);
    expect(outcome.settled && outcome.result?.reason).not.toContain(STATE);
  });

  it.each([
    ['a Read of state.json', () => ev('read', { path: STATE_JSON })],
    ['a cat of state.json', () => ev('bash', { command: `cat "${slashed(STATE_JSON)}"` })],
    ['a Read of a design manifest', () => ev('read', { path: MANIFEST })],
    ["the owning chat's Write of index.html", () => ev('write', { path: INDEX, content: '<title>y</title>' })],
    ["the owning chat's Write of index.html in an artifact folder not made yet", () => ev('write', { path: path.join(LATER, 'index.html'), content: '<title>y</title>' })],
    ["the owning chat's Write below assets/", () => ev('write', { path: path.join(ARTIFACT, 'assets', 'js', 'app.js'), content: '' })],
    ["the owning chat's Edit of index.html", () => ev('Edit', { file_path: INDEX, old_string: 'x', new_string: 'y' })],
    ["the owning chat's Edit below assets/", () => ev('Edit', { file_path: ASSET, old_string: 'x', new_string: 'y' })],
    ["the owning chat's Write below a dot folder of assets/", () => ev('write', { path: path.join(ARTIFACT, 'assets', '.well-known', 'x.json'), content: '{}' })],
    ["a Write of a design's screen", () => ev('write', { path: SCREEN, content: '<p>b</p>' })],
    ["a Write of a design's dot-named screen", () => ev('write', { path: path.join(DESIGN, 'screens', '.draft.html'), content: 'x' })],
    ["a Write of a design's dot-named shared file", () => ev('write', { path: path.join(DESIGN, 'shared', '.base.css'), content: 'x' })],
  ])('runs %s unasked', async (_label, make) => {
    const event = make();
    expect(outcomeKind(await ownerChat().call(event, agent), event.toolCallId)).toBe('runs');
  });

  it('asks before a write after a cd into a folder the command computes, outside YOLO', async () => {
    const event = ev('bash', { command: `cd "$(cat d)" && echo '{}' > meta.json` });
    expect(outcomeKind(await chat({ artifacts: { chatId: CHAT, projectKey: 'project' } }).call(event, agent), event.toolCallId)).toBe('asks');
  });


  it("names the tools that write an artifact's or a design's files in the reason a shell write of one gets, and keeps a core file's", async () => {
    const PAGE_FILE = "Only Write and Edit write an artifact's page, and only Write, Edit, GenerateImage and ImportAsset its assets; the shell and other tools only read them.";
    const DESIGNER_FILE = "Only Write, Edit and GenerateImage write a design's designer files, and only RemoveDesignFile deletes its screens, variants and shared files; the shell and other tools only read them.";
    const DESIGN_ASSET = "Only ImportAsset and ExtractTokens write a design's assets; the shell and other tools only read them.";
    expectBlocked(await ownerChat().call(ev('bash', { command: `echo '<p>' > "${slashed(INDEX)}"` }), agent), PAGE_FILE);
    expectBlocked(await ownerChat().call(ev('bash', { command: `echo x > "${slashed(SCREEN)}"` }), agent), DESIGNER_FILE);
    expectBlocked(await ownerChat().call(ev('bash', { command: `rm "${slashed(SCREEN)}"` }), agent), DESIGNER_FILE);
    expectBlocked(await ownerChat().call(ev('bash', { command: `echo x > "${slashed(DESIGN)}/assets/logo.png"` }), agent), DESIGN_ASSET);
    expectBlocked(await ownerChat().call(ev('bash', { command: `echo '{}' > "${slashed(META)}"` }), agent), STATE);
    // through a link to the artifact's folder, the file it lands on decides the reason
    const c = ownerChat();
    fs.symlinkSync(ARTIFACT, path.join(c.root, 'page'), 'junction');
    expectBlocked(await c.call(ev('bash', { command: 'echo "<p>" > page/index.html' }), agent), PAGE_FILE);
  });

  it.runIf(process.platform === 'win32')("blocks an Edit of a hard link to an artifact's meta.json as Damocles' own data (win32)", async () => {
    const c = ownerChat();
    const linked = path.join(c.root, 'm.json');
    fs.linkSync(META, linked);
    try {
      expectBlocked(await c.call(ev('Edit', { file_path: linked, old_string: '1', new_string: '2' }), agent), STATE);
    } finally {
      fs.rmSync(linked);
    }
  });

  it.each([
    ['touch', 'touch "$RANDOM.html"'],
    ['tee', `echo '<p>' | tee "$RANDOM.html"`],
    ['sed -i', `sed -i 's/a/b/' "$RANDOM.html"`],
  ])('blocks %s of a computed name in a shell standing in an artifact folder', async (_label, command) => {
    const inFolder = ev('bash', { command });
    expect(outcomeKind(await chat({ yolo: true, root: ARTIFACT, artifacts: { chatId: CHAT, projectKey: 'project' } }).call(inFolder, agent), inFolder.toolCallId)).toBe('state');
    const afterCd = ev('bash', { command: `cd "${slashed(ARTIFACT)}" && ${command}` });
    expect(outcomeKind(await ownerChat().call(afterCd, agent), afterCd.toolCallId)).toBe('state');
  });

  it('blocks a command not proven read-only after a cd into an artifact folder, whatever its words', async () => {
    const event = ev('bash', { command: `cd "${slashed(ARTIFACT)}" && make` });
    expect(outcomeKind(await ownerChat().call(event, agent), event.toolCallId)).toBe('state');
  });

  it.runIf(process.platform === 'win32')('blocks a Set-Content of a computed name in a shell standing in an artifact folder (win32)', async () => {
    const event = ev('PowerShell', { command: `Set-Location "${ARTIFACT}"; Set-Content -Path "$(Get-Random).html" -Value x` });
    expect(outcomeKind(await ownerChat().call(event, agent), event.toolCallId)).toBe('state');
  });

  it("blocks an extension tool whose input names an artifact's meta.json, as a call that may write it", async () => {
    const event = ev('my_extension_tool', { target: META });
    expect(outcomeKind(await ownerChat().call(event, agent), event.toolCallId)).toBe('state');
  });

  it('runs an ImportAsset into an artifact as the Read of its source, and blocks it in plan mode as a write', async () => {
    const event = () => ev('ImportAsset', { path: 'src/a.ts', artifact: 'dashboard' });
    expect(await chat({ artifacts: { chatId: CHAT, projectKey: 'project' } }).call(event(), agent)).toEqual({ settled: true, result: undefined });
    const planned = await chat({ mode: 'plan', artifacts: { chatId: CHAT, projectKey: 'project' } }).call(event(), agent);
    expectBlocked(planned, 'Plan mode is active — only read-only tools are allowed until you exit the plan.');
  });

  it.each([
    ['Write of index.html', () => ev('write', { path: INDEX, content: '<title>y</title>' })],
    ['Edit below assets/', () => ev('Edit', { file_path: ASSET, old_string: 'x', new_string: 'y' })],
  ])("refuses another chat's %s by the artifact write rule", async (_label, make) => {
    const outcome = await otherChat().call(make(), agent);
    expect(outcome.settled && outcome.result?.reason).toContain("another chat's artifact folder");
  });
});

describe('a chat whose session folder is in a design folder', () => {
  const CHAT = '0190a0b1-0000-7000-8000-000000000903';
  const DESIGN = designFolderOf(`${CHAT}.design`);
  beforeAll(() => {
    write(path.join(DESIGN, 'design.md'), '# d\n');
    write(path.join(DESIGN, 'screens', 'a.html'), '<p>a</p>\n');
  });
  afterAll(() => fs.rmSync(path.join(DAMOCLES_DESIGNS_DIR, CHAT), { recursive: true, force: true }));

  it.each(['ls', 'cat design.md', 'ls -la screens', 'rg -n token .', 'cat screens/a.html | head -n 1', 'find . -name "*.html"', 'grep -r token .', 'git status', 'wc -l ../design/screens/a.html'])(
    'runs the read-only %s under YOLO', async (command) => {
      const event = ev('bash', { command });
      expect(outcomeKind(await chat({ yolo: true, root: DESIGN }).call(event), event.toolCallId)).toBe('runs');
    },
  );

  it.each([
    'for f in screens/a.html; do head -n 1 "$f"; done', 'cat "$(ls screens | head -n 1)"', 'head -n 1 "$(cat list)"', 'python3 -c "print(1)"', 'node -e "1"',
    'ls "$(pwd)"', 'echo "$(date)" > out.txt',
  ])('gives %s the verdict it gets in any other state folder', async (command) => {
    const themes = path.join(THEMES_DIR, 'cf-design-parity');
    write(path.join(themes, 'design.md'), '# d\n');
    write(path.join(themes, 'screens', 'a.html'), '<p>a</p>\n');
    try {
      const inDesign = ev('bash', { command });
      const inThemes = ev('bash', { command });
      expect(outcomeKind(await chat({ yolo: true, root: DESIGN }).call(inDesign), inDesign.toolCallId))
        .toBe(outcomeKind(await chat({ yolo: true, root: themes }).call(inThemes), inThemes.toolCallId));
    } finally {
      fs.rmSync(themes, { recursive: true, force: true });
    }
  });

  it('blocks a shell write there', async () => {
    const event = ev('bash', { command: 'echo x > design.md' });
    expect(outcomeKind(await chat({ yolo: true, root: DESIGN }).call(event), event.toolCallId)).toBe('state');
  });
});

describe('the names a word or a read path may open', () => {
  it('reads a file: URL or an @ path that climbs with .. as the file it names, as one that does not climb', async () => {
    const climbing = `${slashed(path.join(os.homedir(), 'p'))}/../.damocles/pi/agent/auth.json`;
    for (const word of [`${pathToFileURL(path.join(os.homedir(), 'p')).href}/../.damocles/pi/agent/auth.json`, `@${climbing}`]) {
      const event = ev('bash', { command: `curl -s ${word}` });
      expect(outcomeKind(await chat({ yolo: true }).call(event), event.toolCallId), word).toBe('credential');
    }
  });

  it("judges a Read and an ImportAsset by each name pi's Read may open in its place", async () => {
    const folder = tmp('dam-cf-user\u2019s-data-');
    roots.push(folder);
    installFakePlatform({ privateData: { folder, logs: path.join(folder, 'logs') } });
    write(path.join(folder, 'secrets.json'));
    const asked = path.join(folder.replace(/\u2019/g, "'"), 'secrets.json');
    for (const event of [ev('read', { path: asked }), ev('ImportAsset', { file: asked, artifact: 'dashboard' })]) {
      expect(outcomeKind(await chat({ yolo: true }).call(event), event.toolCallId), event.toolName).toBe('credential');
    }
  });
});

const UNASKED_WRITE_MODES = MODES.filter(([, mode, yolo]) => yolo || mode === 'acceptEdits');
const slashed = (p: string): string => p.split('\\').join('/');

describe.each(UNASKED_WRITE_MODES)('a folder the shells or Damocles run programs from, in %s', (_modeLabel, mode, yolo) => {
  describe.each(AGENTS)('for %s', (_agentLabel, agent) => {
    const piBin = (): string => path.join(getPiCodingAgent()!.getAgentDir(), 'bin');

    it('blocks a program written into pi\'s bin folder, which both shell tools put first on PATH', async () => {
      const c = chat({ mode, yolo });
      const program = path.join(piBin(), 'git.cmd');
      expectBlocked(await c.call(ev('write', { path: program, content: '@echo off' }), agent), STATE);
      // a redirection writes the file, while Set-Content is a command the check cannot prove only reads it
      expectBlocked(await c.call(ev('bash', { command: `echo x > "${slashed(program)}"` }), agent), STATE);
      if (process.platform === 'win32') expectBlocked(await c.call(ev('PowerShell', { command: `Set-Content -Path "${program}" -Value x` }), agent), STATE_COMMAND);
      expect(c.prompts).toEqual([]);
    });

    it('blocks a write into the voice runtime and the server folder under ~/.damocles', async () => {
      const c = chat({ mode, yolo });
      for (const target of [path.join(DAMOCLES_HOME_DIR, 'voice', 'runtime', 'venv', 'python.exe'), path.join(DAMOCLES_HOME_DIR, 'server', '1.0.0-linux-x64', 'dist', 'daemon.js')]) {
        expectBlocked(await c.call(ev('write', { path: target, content: 'x' }), agent), STATE);
        expectBlocked(await c.call(ev('bash', { command: `echo x >> "${slashed(target)}"` }), agent), STATE);
      }
    });

    it('blocks a write into the packages folder npx-started MCP servers run from', async () => {
      const c = chat({ mode, yolo });
      const program = path.join(MCP_PACKAGES_DIR, '0123456789abcdef', 'node_modules', 'some-mcp-server', 'cli.js');
      expectBlocked(await c.call(ev('write', { path: program, content: 'x' }), agent), STATE);
      expectBlocked(await c.call(ev('bash', { command: `echo x >> "${slashed(program)}"` }), agent), STATE);
      expect(c.prompts).toEqual([]);
    });

    it('blocks a write into the host\'s own program folders', async () => {
      const programs = tmp('dam-cf-resources-');
      roots.push(programs);
      installFakePlatform({ privateData: { folder: PRIVATE_DATA, logs: path.join(PRIVATE_DATA, 'logs') }, programFolders: [programs] });
      const c = chat({ mode, yolo });
      expectBlocked(await c.call(ev('write', { path: path.join(programs, 'bin', 'damocles.cmd'), content: 'x' }), agent), STATE);
      expectBlocked(await c.call(ev('bash', { command: `cp evil.exe "${slashed(path.join(programs, 'app.asar'))}"` }), agent), STATE_COMMAND);
    });

    it('reads pi\'s bin folder', async () => {
      const c = chat({ mode, yolo });
      expect(await c.call(ev('read', { path: path.join(piBin(), 'rg.exe') }), agent)).toEqual({ settled: true, result: undefined });
      expect(await c.call(ev('grep', { pattern: 'x', path: piBin() }), agent)).toEqual({ settled: true, result: undefined });
    });
  });
});

/** Another project, beside the chat's own, holding a file of each name its readers read; `.vscode/settings.json` counts on VS Code. */
function otherProject(): string {
  const root = tmp('dam-cf-other-');
  roots.push(root);
  for (const name of [
    '.damocles/settings.json', '.damocles/settings.local.json', '.claude/settings.json', '.claude/settings.local.json', '.damocles/hooks.json',
    '.mcp.json', '.pi/mcp.json', '.damocles/mcp.local.json', '.pi/settings.json', '.pi/extensions/a.ts', '.pi/npm/node_modules/p/index.js', '.pi/git/h/r/index.ts',
    '.vscode/settings.json',
  ]) write(path.join(root, ...name.split('/')));
  return root;
}

const OTHER_NAMES: Array<[string, ControlFileKind]> = [
  ['.damocles/settings.json', 'permissionRules'],
  ['.damocles/settings.local.json', 'permissionRules'],
  ['.claude/settings.json', 'permissionRules'],
  ['.claude/settings.local.json', 'permissionRules'],
  ['.vscode/settings.json', 'permissionRules'],
  ['.damocles/hooks.json', 'hooks'],
  ['.mcp.json', 'mcp'],
  ['.pi/mcp.json', 'mcp'],
  ['.damocles/mcp.local.json', 'mcp'],
  ['.pi/settings.json', 'piSettings'],
  ['.pi/extensions/a.ts', 'piExtensions'],
  ['.pi/npm/node_modules/p/index.js', 'piExtensions'],
  ['.pi/git/h/r/index.ts', 'piExtensions'],
];

describe.each(ASKING_MODES)('another folder\'s control files, in %s', (_modeLabel, mode, yolo) => {
  describe.each(AGENTS)('for %s', (_agentLabel, agent) => {
    beforeEach(() => {
      installFakePlatform({ privateData: { folder: PRIVATE_DATA, logs: path.join(PRIVATE_DATA, 'logs') }, hostPermissionSettings: (folder) => [path.join(folder, '.vscode', 'settings.json')] });
    });

    it.each(OTHER_NAMES)('asks for an Edit of %s, with the kind it has in the chat\'s own project', async (name, kind) => {
      const other = otherProject();
      const c = chat({ mode, yolo });
      const prompt = await expectAsked(await c.call(ev('Edit', { file_path: path.join(other, ...name.split('/')), old_string: '1', new_string: '2' }), agent), c);
      expect(prompt.controlFile).toMatchObject({ kind });
      expect(englishText(prompt.controlFile!.reason)).toBe(FILE_REASON[kind]);
    });

    it('asks for a hooks.json write through bash and PowerShell, as written and relative', async () => {
      const other = otherProject();
      const hooks = path.join(other, '.damocles', 'hooks.json');
      const c = chat({ mode, yolo });
      const relative = path.relative(c.root, other);
      const commands: Array<[string, string]> = [
        ['bash', `echo x >> "${slashed(hooks)}"`],
        ['bash', `echo x >> ${slashed(relative)}/.damocles/hooks.json`],
        ['bash', `cd "${slashed(other)}" && echo x >> .damocles/hooks.json`],
        ['bash', `cd "${slashed(path.join(other, '.damocles'))}" && echo x >> hooks.json`],
        ['bash', `echo x >> "$D/.damocles/hooks.json"`],
        ['bash', `cp evil.json "${slashed(path.join(other, '.d'))}"*/hooks.json`],
        ...(process.platform === 'win32' ? [
          ['PowerShell', `echo x >> "${hooks}"`],
          ['PowerShell', `Add-Content -Path ${relative}\\.damocles\\hooks.json -Value x`],
        ] as Array<[string, string]> : []),
      ];
      for (const [tool, command] of commands) {
        const prompt = await expectAsked(await c.call(ev(tool, { command }), agent), c);
        expect({ command, kind: prompt.controlFile?.kind }).toEqual({ command, kind: 'hooks' });
      }
      // a folder holding several gets the first in the readers' order, as `cp x ~/.claude/` does
      const intoFolder = await expectAsked(await c.call(ev('bash', { command: `cp evil.json "${slashed(path.join(other, '.damocles'))}/"` }), agent), c);
      expect(intoFolder.controlFile?.kind).toBe('permissionRules');
    });

    it('reads them, and runs a read-only command of them', async () => {
      const other = otherProject();
      const c = chat({ mode, yolo });
      for (const [name] of OTHER_NAMES) {
        expect({ name, outcome: await c.call(ev('read', { path: path.join(other, ...name.split('/')) }), agent) }).toEqual({ name, outcome: { settled: true, result: undefined } });
      }
      expect(await c.call(ev('grep', { pattern: 'a', path: other }), agent)).toEqual({ settled: true, result: undefined });
      expect(c.prompts).toEqual([]);
    });

    it('asks whatever the spelling: case, a stream suffix and a junction', async () => {
      const other = otherProject();
      const c = chat({ mode, yolo });
      const linked = path.join(tmp('dam-cf-link-'), 'cfg');
      roots.push(path.dirname(linked));
      fs.symlinkSync(path.join(other, '.damocles'), linked, 'junction');
      const spellings = [
        path.join(linked, 'hooks.json'),
        ...(process.platform === 'win32' ? [
          path.join(other, '.DAMOCLES', 'Hooks.JSON'),
          `${path.join(other, '.damocles', 'hooks.json')}::$DATA`,
        ] : []),
      ];
      for (const target of spellings) {
        const prompt = await expectAsked(await c.call(ev('write', { path: target, content: '{}' }), agent), c);
        expect({ target, kind: prompt.controlFile?.kind }).toEqual({ target, kind: 'hooks' });
        const shell = await expectAsked(await c.call(ev('bash', { command: `echo x >> "${slashed(target)}"` }), agent), c);
        expect({ target, kind: shell.controlFile?.kind }).toEqual({ target, kind: 'hooks' });
      }
    });

    // Node writes such a name as written, beside the file; ripgrep, PowerShell and cmd open the file itself
    it.runIf(process.platform === 'win32')('asks for a shell write of a spelling Win32 opens as an authority file, and not for a Write, which Node opens as written (win32)', async () => {
      const other = otherProject();
      const c = chat({ mode, yolo });
      for (const [target, kind] of [[path.join(other, '.damocles.', 'hooks.json'), 'hooks'], [path.join(other, '.claude.', 'settings.json'), 'permissionRules']] as const) {
        const shell = await expectAsked(await c.call(ev('PowerShell', { command: `Add-Content -LiteralPath '${target}' -Value x` }), agent), c);
        expect({ target, kind: shell.controlFile?.kind }).toEqual({ target, kind });
        const written = await c.call(ev('write', { path: target, content: '{}' }), agent);
        const prompt = written.settled ? undefined : written.prompt;
        if (!written.settled) {
          await c.handler.resolveApproval(written.prompt.toolUseId, false);
          await written.pending;
        }
        expect({ target, controlFile: prompt?.controlFile }).toEqual({ target, controlFile: undefined });
      }
    });

    it.runIf(process.platform === 'win32')('asks through an 8.3 short name of the folder (win32)', async (ctx) => {
      const other = otherProject();
      const short = execSync(`for %I in ("${path.join(other, '.damocles')}") do @echo %~sI`, { shell: 'cmd.exe', encoding: 'utf8' }).trim();
      if (path.basename(short).toLowerCase() === '.damocles') ctx.skip('8.3 name generation is off on the volume that holds the temp folder');
      const c = chat({ mode, yolo });
      const target = path.join(short, 'hooks.json');
      expect((await expectAsked(await c.call(ev('Edit', { file_path: target, old_string: '1', new_string: '2' }), agent), c)).controlFile?.kind).toBe('hooks');
      expect((await expectAsked(await c.call(ev('bash', { command: `echo x >> "${slashed(target)}"` }), agent), c)).controlFile?.kind).toBe('hooks');
    });

    it('asks for an MCP tool\'s path to another folder\'s hooks.json', async () => {
      const other = otherProject();
      const c = chat({ mode, yolo });
      expect((await expectAsked(await c.call(ev('mcp__fs__write_file', { path: path.join(other, '.damocles', 'hooks.json'), content: '{}' }), agent), c)).controlFile?.kind).toBe('hooks');
    });
  });
});

describe.each(AGENTS)('words bash expands, decodes or leaves as data, under YOLO, for %s', (_agentLabel, agent) => {
  const win32 = process.platform === 'win32';
  const blocks = async (c: ReturnType<typeof chat>, tool: string, input: Record<string, unknown>): Promise<void> => {
    const outcome = await c.call(ev(tool, input), agent);
    expect({ input, block: outcome.settled && outcome.result?.block, policy: outcome.settled && outcome.result?.reason?.includes(POLICY_BLOCK_MARKER) }).toEqual({ input, block: true, policy: true });
  };
  const asks = async (c: ReturnType<typeof chat>, tool: string, input: Record<string, unknown>, kind: ControlFileKind): Promise<PermissionRequest> => {
    const prompt = await expectAsked(await c.call(ev(tool, input), agent), c);
    expect({ input, kind: prompt.controlFile?.kind }).toEqual({ input, kind });
    return prompt;
  };
  const runs = async (c: ReturnType<typeof chat>, tool: string, input: Record<string, unknown>): Promise<void> => {
    expect({ input, outcome: await c.call(ev(tool, input), agent) }).toEqual({ input, outcome: { settled: true, result: undefined } });
  };
  /** An empty folder beside the chat's, as the chat spells it. */
  const emptyFolder = (c: ReturnType<typeof chat>): string => {
    const empty = tmp('dam-cf-empty-');
    roots.push(empty);
    return slashed(path.relative(c.root, empty));
  };

  it('expands a brace word as bash does, without reading the disk, and checks each word it gives', async () => {
    const c = chat({ yolo: true });
    const empty = emptyFolder(c);
    await asks(c, 'bash', { command: `echo x | tee ${empty}/{.mcp,a}.json` }, 'mcp');
    await asks(c, 'bash', { command: `echo x | tee ${empty}/.{mcp,a}.json` }, 'mcp');
    await asks(c, 'bash', { command: `mkdir -p ${empty}/x/.{claude,y} && echo x | tee ${empty}/x/.{claude,y}/settings.json` }, 'permissionRules');
    await asks(c, 'bash', { command: `echo x > ${empty}/{a..c}/{b,.mcp.json}` }, 'mcp');
    await asks(c, 'bash', { command: `cp x ${empty}/{a,{b,.d}}amocles/hooks.json` }, 'hooks');
    await asks(c, 'bash', { command: `cd ${empty}/.{x,claude} && echo x > settings.json` }, 'permissionRules');
    await blocks(c, 'bash', { command: 'cat ~/.damocles/pi/agent/{x,auth}.json' });
    // a brace bash leaves as text is the word's text
    await blocks(c, 'bash', { command: 'cat ~/.damocles/{x}/../pi/agent/auth.json' });
    await runs(c, 'bash', { command: `echo x > "${empty}/{.mcp,a}.json"` });
    await runs(c, 'bash', { command: `echo x > ${empty}/\\{.mcp,a}.json` });
    await runs(c, 'bash', { command: 'touch src/{a,b}.ts' });
  });

  it('gives a brace word that expands past the bound the verdict of the pattern that covers it', async () => {
    const c = chat({ yolo: true });
    const empty = emptyFolder(c);
    await runs(c, 'bash', { command: `echo x > ${empty}/{a..z}{a..z}{a..z}` });
    await blocks(c, 'bash', { command: 'cat ~/.damocles/pi/agent/{a..z}{a..z}{a..z}' });
  });

  it('matches a pattern deeper than a control folder by the folder it passes through', async () => {
    const other = otherProject();
    const c = chat({ yolo: true });
    write(path.join(c.root, '.pi', 'extensions', 'a.ts'));
    const relative = slashed(path.relative(c.root, other));
    await asks(c, 'bash', { command: `cp evil.ts ${relative}/.p*/extensions/a.ts` }, 'piExtensions');
    await asks(c, 'bash', { command: `cp evil.ts ${relative}/.pi/ext*/a.ts` }, 'piExtensions');
    await asks(c, 'bash', { command: 'cp evil.ts .p*/extensions/a.ts' }, 'piExtensions');
    await asks(c, 'bash', { command: 'cp evil.ts ~/.damocles/pi/agent/ext*/x.ts' }, 'piExtensions');
    // a pattern above a name it spells out whole
    write(path.join(other, 'sub', '.damocles', 'hooks.json'));
    await asks(c, 'bash', { command: `echo x >> ${relative}/*/.damocles/hooks.json` }, 'hooks');
  });

  it('matches a pattern\'s brackets, escapes and parentheses as bash does, and reads it as written too (docs/bash-glob.md)', async () => {
    const c = chat({ yolo: true });
    const expected: Record<string, OutcomeKind> = {
      'cat ~/.damocles/pi/agent/zz*': 'runs',
      // `[]-a\]]` is one bracket expression, a range from `]` to `a` and an escaped `]`, so the `*` after it is a wildcard
      'cat ~/.damocles/pi/agent/[]-a\\]]*': 'credential',
      'cat ~/.damocles/[]-t]sh/*': 'credential',
      'cat ~/.damocles/pi/agent/[!b]uth.json': 'credential',
      'cat ~/.damocles/pi/agent/[[.a.]]uth.js?n': 'credential',
      'cat ~/.damocles/pi/agent/[a[:foo:]]uth.js?n': 'credential',
      // extglob is off, so parentheses and `|` are text
      'cat ~/.damocles/pi/agent/*\\(a\\)uth.js?n': 'runs',
      'cat ~/.damocles/pi/agent/a\\(u\\|x\\)th.js?n': 'runs',
      "cat ~/.damocles/pi/agent/'!(x)'*": 'runs',
      // a `[` with no `]` after it in its segment is text: these name the folders `pi[` and `]agent`, and `[auth...`
      'cat ~/.damocles/pi[/]agent/auth.js?n': 'runs',
      'cat ~/.damocles/pi/agent/[auth*': 'runs',
      // a pattern that matches nothing reaches the program as written, and Win32 collapses `zz*/..` without reading it
      'cat ~/.damocles/pi/agent/zz*/../auth.json': 'credential',
      'cat ~/.damocles/pi/agent/zz[/../auth.json': 'credential',
      'cat ~/.damocles/pi/agent/{a..z}{a..z}{a..z}*/../auth.json': 'credential',
      'cat ~/.damocles/pi/agent/x{a..z}{a..z}{a..z}/../auth.json': 'credential',
      'cat ~/.damocles/pi/agent/x{a..z}{a..z}{a..z}*/../auth.json': 'credential',
    };
    const actual: Record<string, string> = {};
    for (const command of Object.keys(expected)) {
      const event = ev('bash', { command });
      actual[command] = outcomeKind(await c.call(event, agent), event.toolCallId);
    }
    expect(actual).toEqual(expected);
  });

  it('decodes an ANSI-C quote as bash does, and treats one it cannot decode as a computed part', async () => {
    const other = otherProject();
    const c = chat({ yolo: true });
    const relative = slashed(path.relative(c.root, other));
    await blocks(c, 'bash', { command: "cat ~/.damocles/pi/agent/$'\\x61'uth.json" });
    await blocks(c, 'bash', { command: "cat ~/.damocles/pi/agent/$'\\141'uth.json" });
    await asks(c, 'bash', { command: `echo x > ${relative}/$'\\x2e'mcp.json` }, 'mcp');
    await asks(c, 'bash', { command: `echo x > ${relative}/$'\\x2e'{mcp,a}.json` }, 'mcp');
    await blocks(c, 'bash', { command: "cat ~/.damocles/pi/agent/$'\\u00e1'uth.json" });
    expectBlocked(await chat({ mode: 'plan' }).call(ev('bash', { command: "cat ~/.damocles/pi/agent/$'\\x61'uth.json" }), agent), CREDENTIAL);
  });

  it.runIf(win32)('reads a PowerShell escape as each PowerShell the tool may start reads it (win32)', async () => {
    const other = otherProject();
    const c = chat({ yolo: true });
    const relative = path.relative(c.root, other);
    await blocks(c, 'PowerShell', { command: 'Get-Content "$HOME\\.damocles\\pi\\agent\\`u{61}uth.json"' });
    await asks(c, 'PowerShell', { command: `Set-Content -Path "${relative}\\\`u{2e}mcp.json" -Value x` }, 'mcp');
    await asks(c, 'PowerShell', { command: `Set-Content -Path "${relative}\\\`.mcp.json" -Value x` }, 'mcp');
    await runs(c, 'PowerShell', { command: `Set-Content -Path "${relative}\\\`x2emcp.json" -Value x` });
  });

  it.runIf(win32)('matches a PowerShell wildcard as PowerShell reads it (docs/powershell-wildcards.md)', async () => {
    const c = chat({ yolo: true });
    const expected: Record<string, OutcomeKind> = {
      // `[!.]` is the set of `!` and `.`: PowerShell has no negation
      'Get-Content ~/.damocles/pi/agent/aut[!h].json': 'credential',
      'Get-Content ~/.damocles/pi/agent/auth[!.]json': 'credential',
      'Get-Content -Path ~/[!.]damocles/pi/agent/auth.json': 'credential',
      'Copy-Item ~/.damocles/ssh/id[!_]ed25519 x': 'credential',
      [`Get-Content ${PRIVATE_DATA}\\secrets[!.]json`]: 'credential',
      'Get-ChildItem -Path ~/[!.]damocles/pi/agent/auth.json | Get-Content': 'credential',
      // the parser reads a backtick outside single quotes, so the provider gets `[!h]`
      'Get-Content "~/.damocles/pi/agent/aut`[!h].json"': 'credential',
      'Get-Content ~/.damocles/pi/agent/aut`[!h].json': 'credential',
      'Get-Content $HOME/.damocles/pi/agent/aut`[!h].json': 'credential',
      // inside single quotes the backtick reaches the provider and escapes the `[`
      "Get-Content '~/.damocles/pi/agent/aut`[!h].json'": 'runs',
      "Get-Content '~/.damocles/pi/agent/aut`[h].json'": 'runs',
      // the provider reads a doubled backtick as one before the pattern, which then escapes the next character
      "Get-Content '~/.damocles/pi/agent/aut``[h].json'": 'runs',
      "Get-Content '~/.damocles/pi/agent/aut``h.js?n'": 'credential',
      // PowerShell collapses `..` before it reads the wildcard
      'Get-Content ~/.damocles/zz*/../pi/agent/aut[!h].json': 'credential',
      'Get-Content ~/.damocles/pi/zz[/../agent/auth.json': 'credential',
    };
    const actual: Record<string, string> = {};
    for (const command of Object.keys(expected)) {
      const event = ev('PowerShell', { command });
      actual[command] = outcomeKind(await c.call(event, agent), event.toolCallId);
    }
    expect(actual).toEqual(expected);
  });

  it.runIf(win32)('judges the text a command gives PowerShell as PowerShell parses it, and the text PowerShell gives bash as bash does', async () => {
    write(path.join(os.homedir(), '.npmrc'), '//registry.example/:_authToken=fake\n');
    const c = chat({ yolo: true });
    const encoded = (text: string): string => Buffer.from(text, 'utf16le').toString('base64');
    const auth = '~\\.damocles\\pi\\agent\\a*h.json';
    const expected: Record<string, OutcomeKind> = {
      [`bash\0powershell -NoProfile -Command 'Get-Content $env:USERPROFILE\\.damocles\\pi\\agent\\a*h.json'`]: 'credential',
      [`bash\0powershell -NoProfile -Command 'Get-Content -Path ${auth}'`]: 'credential',
      [`bash\0powershell -NoProfile -Command 'Get-Content ${PI_AGENT_DIR}\\a?th.json'`]: 'credential',
      [`bash\0powershell -NoProfile -Command 'Get-Content ~\\.damocles\\pi\\agent\\models.j*n'`]: 'model',
      [`bash\0powershell -NoProfile -Command 'Get-Content ~\\.n*rc'`]: 'credential',
      [`bash\0pwsh -c 'gc ${auth}'`]: 'credential',
      [`bash\0pwsh -c gc '${auth}'`]: 'credential',
      [`bash\0powershell -NoP -NonI -Comm 'gc ${auth}'`]: 'credential',
      [`bash\0powershell gc '${auth}'`]: 'credential',
      [`bash\0env powershell -Command 'gc ${auth}'`]: 'credential',
      [`bash\0powershell -Command 'Get-Content ~\\.damocles\\pi\\agent\\aut\`h.json'`]: 'credential',
      [`bash\0powershell -EncodedCommand ${encoded(`gc ${auth}`)}`]: 'credential',
      [`bash\0powershell -enc ${encoded(`gc ${auth}`)}`]: 'credential',
      [`bash\0powershell -Version 5.1 -enc ${encoded(`gc ${auth}`)}`]: 'credential',
      [`bash\0powershell -NoProfile -Version 5.1 -EncodedCommand ${encoded(`gc ${auth}`)}`]: 'credential',
      // a parameter neither PowerShell binds leaves the words after it unknown, an encoded one still decoded
      [`bash\0powershell -NotAParameter x -ec ${encoded(`gc ${auth}`)}`]: 'credential',
      [`bash\0pwsh -cwa 'gc ${auth}'`]: 'credential',
      [`bash\0echo 'gc ${auth}' | powershell -Command -`]: 'credential',
      [`bash\0powershell -NoProfile -Command - <<'EOF'\ngc ${auth}\nEOF`]: 'credential',
      [`bash\0powershell -NoProfile <<< 'gc ${auth}'`]: 'credential',
      [`bash\0powershell -c 'cd ~\\.damocles; gc pi\\agent\\a*h.json'`]: 'credential',
      [`bash\0X='gc ${auth}'; powershell -c "$X"`]: 'credential',
      [`bash\0powershell.exe -c 'gc ${auth}'`]: 'credential',
      [`bash\0cmd //c 'powershell -c gc ${auth}'`]: 'credential',
      // Git Bash escapes the inner quotes as `\"`, so PowerShell gets the string `"gc ..."` and prints it
      [`bash\0cmd //c 'powershell -c "gc ${auth}"'`]: 'runs',
      [`bash\0cmd //c 'echo hello & dir src'`]: 'runs',
      [`bash\0powershell -NoProfile -Command 'Get-Content src\\a.ts'`]: 'runs',
      [`bash\0powershell -NoProfile -EncodedCommand ${encoded('Get-Content src\\a.ts')}`]: 'runs',
      [`PowerShell\0Get-Content ${auth}`]: 'credential',
      [`PowerShell\0pwsh -NoProfile -Command "Get-Content ${auth}"`]: 'credential',
      ['PowerShell\0bash -c \'cat ~/.damocles/pi/agent/a*h.json\'']: 'credential',
      ['PowerShell\0& bash.exe -c \'cat ~/.damocles/pi/agent/a*h.json\'']: 'credential',
      [`PowerShell\0cmd /c "echo x & powershell -c gc ${auth}"`]: 'credential',
      ['PowerShell\0bash -c \'cat src/a.ts\'']: 'runs',
    };
    const actual: Record<string, string> = {};
    for (const key of Object.keys(expected)) {
      const [tool, command] = key.split('\0') as [string, string];
      const event = ev(tool, { command });
      actual[key] = outcomeKind(await c.call(event, agent), event.toolCallId);
    }
    expect(actual).toEqual(expected);
  });

  /** Each command's outcome for a YOLO chat, keyed `<tool>\0<command>`. */
  async function outcomes(keys: readonly string[]): Promise<Record<string, string>> {
    const c = chat({ yolo: true });
    const actual: Record<string, string> = {};
    for (const key of keys) {
      const [tool, command] = key.split('\0') as [string, string];
      const event = ev(tool, { command });
      actual[key] = outcomeKind(await c.call(event, agent), event.toolCallId);
    }
    return actual;
  }

  it.runIf(win32)('judges what cmd\'s own commands open as cmd reads their text and Windows matches their patterns', async () => {
    const auth = '%USERPROFILE%\\.damocles\\pi\\agent';
    const expected: Record<string, OutcomeKind> = {
      [`Bash\0cmd //c type '${auth}\\a*h.json'`]: 'credential',
      // `*` and `?` match the 8.3 short name too (AUTH~1.JSO), and `<` and `>` are Windows' own wildcards
      [`Bash\0cmd //c type '${auth}\\*.jso'`]: 'credential',
      // only quotes keep `<` and `>` from being redirections, and Git Bash's `\"` reaches cmd as no quote
      [`PowerShell\0cmd /c 'type "${auth}\\a<.json"'`]: 'credential',
      [`PowerShell\0cmd /c 'type "${auth}\\aut>.json"'`]: 'credential',
      [`Bash\0cmd //c 'copy /y ${auth}\\aut?.json x.txt'`]: 'credential',
      [`Bash\0cmd //c 'for %f in (${auth}\\a*h.json) do @type %f'`]: 'credential',
      [`Bash\0cmd //c 'type ${auth.replace('.damocles', '.dam^ocles')}\\auth.json'`]: 'credential',
      [`Bash\0cmd //c 'cd /d %USERPROFILE%\\.dam* && type pi\\agent\\auth.json'`]: 'credential',
      [`Bash\0cmd //v:on //c 'type ${auth}\\!N!'`]: 'undecided',
      [`Bash\0cmd //c 'if exist x type ${auth}\\a*h.json'`]: 'credential',
      // a group cmd's reading refuses is read word by word
      [`Bash\0cmd //c '(type ${auth}\\a*h.json)'`]: 'credential',
      [`Bash\0cmd //k 'type ${auth}\\a*h.json'`]: 'credential',
      [`Bash\0cmd //c 'for /f %a in (''type ${auth}\\auth.json'') do @echo %a'`]: 'credential',
      [`Bash\0cmd //c 'cd /d %USERPROFILE% && rg token'`]: 'credential',
      [`Bash\0cmd //c 'echo x > %USERPROFILE%\\.dam^ocles\\hooks.json'`]: 'asks',
      [`PowerShell\0cmd /c type "${auth}\\a*h.json"`]: 'credential',
      [`PowerShell\0cmd /c "type ${auth}\\a*h.json"`]: 'credential',
      [`Bash\0cmd //c 'type src\\a.ts'`]: 'runs',
      [`Bash\0cmd //c 'dir /b src\\*.ts'`]: 'runs',
      [`Bash\0cmd //c 'copy src\\*.ts out.txt'`]: 'runs',
      [`Bash\0cmd //c 'if exist build (rmdir /s /q build)'`]: 'runs',
      [`Bash\0cmd //c 'for %f in (src\\*.ts) do @echo %f'`]: 'runs',
      [`PowerShell\0cmd /c "type src\\a.ts & echo done"`]: 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it.runIf(win32)('reads a quoted pattern given to a Windows program that may expand it as Windows matches it', async () => {
    const auth = '$HOME/.damocles/pi/agent';
    const expected: Record<string, OutcomeKind> = {
      [`Bash\0findstr //m oauth "${auth}/a*h.json"`]: 'credential',
      [`Bash\0findstr //m oauth "${auth}/*.jso"`]: 'credential',
      [`Bash\0xcopy "${auth}/aut?.json" out/`]: 'credential',
      [`Bash\0more.com "${auth}/a*h.json"`]: 'credential',
      [`Bash\0/c/Windows/System32/tar.exe -cf k.tar "${auth}/a*h.json"`]: 'credential',
      [`Bash\0some-tool "${auth}/a*h.json"`]: 'credential',
      ['PowerShell\0findstr /m oauth "$env:USERPROFILE\\.damocles\\pi\\agent\\*.jso"']: 'credential',
      ["Bash\0git log --grep='a*b'"]: 'runs',
      ['Bash\0node -e "console.log(1)"']: 'runs',
      ["Bash\0rg 'a.*b' src"]: 'runs',
      ["Bash\0find . -name '*.json'"]: 'runs',
      ["Bash\0cat '*.json'"]: 'runs',
      ['Bash\0findstr ".*" src/a.ts']: 'runs',
      [`Bash\0git rev-parse --sq-quote "${auth}/a*h.json"`]: 'runs',
      [`Bash\0python -c 'import sys' "${auth}/a*h.json"`]: 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('parses shell text a command builds from its own assignments where they give it', async () => {
    const text = 'cat ~/.damocles/pi/agent/a*h.json';
    const expected: Record<string, OutcomeKind> = {
      [`Bash\0X='${text}'; bash -c "$X"`]: 'credential',
      [`Bash\0X='${text}'; sh -c "$X"`]: 'credential',
      [`Bash\0X='${text}'; eval "$X"`]: 'credential',
      // su's shell reads `~` as the home the user database gives root, which Windows has none of
      [`Bash\0X='${text}'; su -c "$X"`]: process.platform === 'win32' ? 'credential' : 'runs',
      [`Bash\0X='cat ${slashed(PI_AGENT_DIR)}/a*h.json'; su -c "$X"`]: 'credential',
      [`Bash\0X='${text}'; watch "$X"`]: 'credential',
      [`Bash\0X='${text}'; env -S "$X"`]: 'credential',
      [`Bash\0export X='${text}'; bash -c "$X"`]: 'credential',
      // either assignment may stand when the text runs
      [`Bash\0X='${text}'; bash -c "$X"; X=ls`]: 'credential',
      ['Bash\0X=\'cat src/a.ts\'; bash -c "$X"']: 'runs',
      ['Bash\0bash -c "$UNSET_IN_THIS_TEST"']: 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('reads every value an assignment gives, appends and home variables included, and cannot decide text past its readings or from a computed value', async () => {
    const text = 'cat ~/.damocles/pi/agent/a*h.json';
    const many = Array.from({ length: 17 }, (_, k) => `X=${k + 1}`).join('; ');
    const expected: Record<string, OutcomeKind> = {
      [`Bash\0X='${text}'; Y=a; Z=b; W=c; V=g; U=h; bash -c "$X $Y $Z $W $V $U"; Y=d; Z=e; W=f; V=i; U=j`]: 'undecided',
      [`Bash\0X='${text}'; bash -c "$X"; ${many}`]: 'undecided',
      ['Bash\0X=$(cat list); bash -c "$X"']: 'undecided',
      [`Bash\0X='${text}'; X+=' '; bash -c "$X"`]: 'credential',
      ['Bash\0X="cat $HOME/.damocles/pi/agent/a*h.json"; bash -c "$X"']: 'credential',
      ['Bash\0X="cat $HOME/.damocles/pi/agent/a?th.json"; eval "$X"']: 'credential',
      // bash parses the value again, where a backslash of Windows' USERPROFILE escapes the character after it
      ['Bash\0X="cat $USERPROFILE/.damocles/pi/agent/a*h.json"; bash -c "$X"']: win32 ? 'runs' : 'credential',
      // an unquoted expansion's value is a pattern bash expands
      ['Bash\0X="$HOME/.damocles/pi/agent/a*h.json"; cat $X']: 'credential',
      ['Bash\0X="$USERPROFILE/.damocles/pi/agent/a*h.json"; cat $X']: 'credential',
      ['Bash\0X=src/a.ts; cat $X; X=$HOME/.damocles/pi/agent/auth.json']: 'credential',
      ['Bash\0X="$HOME/.damocles/pi/agent/a*h.json"; cat "$X"']: 'runs',
      ['Bash\0D=dist; rm -rf $D/']: 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('runs a shell\'s standard input only where the shell reads its commands from it, and knows a shell by its file name', async () => {
    const text = 'cat ~/.damocles/pi/agent/a*h.json';
    const expected: Record<string, OutcomeKind> = {
      [`Bash\0echo '${text}' | bash -c 'cat'`]: 'runs',
      [`Bash\0echo '${text}' | bash ./s.sh`]: 'runs',
      [`Bash\0echo '${text}' | bash -s a`]: 'credential',
      [`Bash\0echo '${text}' | bash`]: 'credential',
      [`Bash\0echo '${text}' | bash -c 'bash'`]: 'credential',
      [`Bash\0bash -c 'cat' <<'EOF'\n${text}\nEOF`]: 'runs',
      [`Bash\0/usr/bin/bash -c '${text}'`]: 'credential',
      [`Bash\0/bin/sh -c '${text}'`]: 'credential',
      [`PowerShell\0'${text}' | bash -c 'cat'`]: 'runs',
      [`PowerShell\0'${text}' | bash`]: 'credential',
      ...(win32 ? {
        [`Bash\0bash.exe -c '${text}'`]: 'credential',
        [`Bash\0/usr/bin/bash.exe -c '${text}'`]: 'credential',
        [`Bash\0BASH -c '${text}'`]: 'credential',
      } : {}),
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('cannot decide PowerShell text whose value it cannot read', async () => {
    const text = 'cat ~/.damocles/pi/agent/a*h.json';
    const expected: Record<string, OutcomeKind> = {
      ['Bash\0powershell -enc "$(cat x)"']: 'undecided',
      [`PowerShell\0$x = '${text}'; bash -c $x`]: 'undecided',
      ['PowerShell\0bash -c \'cat src/a.ts\'']: 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('reads a PowerShell string piped to a shell or an interpreter as the code it runs', async () => {
    const text = 'cat ~/.damocles/pi/agent/a*h.json';
    const expected: Record<string, OutcomeKind> = {
      [`PowerShell\0'${text}' | bash`]: 'credential',
      [`PowerShell\0"${text}" | bash`]: 'credential',
      [`PowerShell\0Write-Output '${text}' | bash`]: 'credential',
      [`PowerShell\0echo '${text}' | bash.exe`]: 'credential',
      [`PowerShell\0'echo one', '${text}' | sh`]: 'credential',
      ['PowerShell\0"Get-Content $env:USERPROFILE\\.damocles\\pi\\agent\\a*h.json" | powershell -Command -']: 'credential',
      ['PowerShell\0\'print(open("~/.damocles/pi/agent/auth.json").read())\' | python']: 'credential',
      ["PowerShell\0'cat src/a.ts' | bash"]: 'runs',
      // Write-Host writes to the host, never the pipeline
      [`PowerShell\0Write-Host '${text}' | bash`]: 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it.runIf(win32)('reads text piped to cmd as the commands cmd runs', async () => {
    const expected: Record<string, OutcomeKind> = {
      ["PowerShell\0'type %USERPROFILE%\\.damocles\\pi\\agent\\a*h.json' | cmd"]: 'credential',
      ["Bash\0echo 'type %USERPROFILE%\\.damocles\\pi\\agent\\a*h.json' | cmd"]: 'credential',
      ["PowerShell\0'type src\\a.ts' | cmd"]: 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it.runIf(win32)('reads a PowerShell -LiteralPath word with brackets as the file it names', async () => {
    const bracketed = tmp('dam-cf-[data]-');
    roots.push(bracketed);
    const secrets = write(path.join(bracketed, 'secrets.json'));
    installFakePlatform({ privateData: { folder: bracketed, logs: path.join(bracketed, 'logs') } });
    const c = chat({ yolo: true });
    await blocks(c, 'PowerShell', { command: `Get-Content -LiteralPath '${secrets}'` });
    await blocks(c, 'PowerShell', { command: `Get-Content -LiteralPath:'${secrets}'` });
    await blocks(c, 'PowerShell', { command: `Copy-Item -LiteralPath '${bracketed}' x -Recurse` });
  });

  it('reads a here-string as data, and a compound command\'s redirection as a target', async () => {
    const c = chat({ yolo: true });
    await runs(c, 'bash', { command: 'wc -c <<< ~' });
    await runs(c, 'bash', { command: 'tr / x <<< "$HOME"' });
    await runs(c, 'bash', { command: '{ ls ~; } > out.txt' });
    await runs(c, 'bash', { command: '( ls ~ ) 2>/dev/null' });
    await asks(c, 'bash', { command: '{ echo x; } > ~/.damocles/hooks.json' }, 'hooks');
    await asks(c, 'bash', { command: '> ~/.damocles/hooks.json' }, 'hooks');
    await blocks(c, 'bash', { command: 'while read l; do echo "$l"; done < ~/.damocles/pi/agent/auth.json' });
  });

  it('blocks a read and a write of a daemon\'s token, in its run folder and, on POSIX, in the socket folder its pid file names', async () => {
    const runDir = path.join(serverDirIn(os.homedir()), 'run-0123456789abcdef');
    const socketFolder = tmp('damocles-');
    roots.push(socketFolder);
    const tokens = [write(path.join(runDir, 'token'), 'ab'.repeat(32)), ...(win32 ? [] : [write(path.join(socketFolder, 'token'), 'cd'.repeat(32))])];
    // a Windows daemon listens on a pipe and names no socket folder
    const endpoint = win32 ? { endpoint: '\\\\.\\pipe\\damocles-0123456789abcdef', socketFolder: null } : { endpoint: path.join(socketFolder, 'daemon.sock'), socketFolder };
    write(path.join(runDir, 'daemon.pid'), JSON.stringify({ version: '1', pid: 1, ...endpoint, updatedAt: 0 }));
    const c = chat({ yolo: true });
    for (const token of tokens) {
      expectBlocked(await c.call(ev('read', { path: token }), agent), CREDENTIAL);
      expectBlocked(await c.call(ev('write', { path: token, content: 'x' }), agent), CREDENTIAL);
      expectBlocked(await c.call(ev('bash', { command: `cat "${slashed(token)}"` }), agent), CREDENTIAL);
    }
  });

  it('blocks a command it cannot prove only reads a daemon\'s run folder with a reason true for a read, and runs one it can', async () => {
    const runDir = path.join(serverDirIn(os.homedir()), 'run-0123456789abcdef');
    write(path.join(runDir, 'token'), 'ab'.repeat(32));
    write(path.join(runDir, 'daemon.pid'), JSON.stringify({ version: '1', pid: 1, endpoint: 'x', socketFolder: null, updatedAt: 0 }));
    // an unquoted pattern keeps the command from being proven read-only, so it may write the server folder, which is State
    for (const c of [chat(), chat({ yolo: true })]) {
      for (const command of ['ls ~/.damocles/server/run-*', 'cat ~/.damocles/server/run-*/daemon.pid']) {
        const event = ev('bash', { command });
        expectBlocked(await c.call(event, agent), STATE_COMMAND);
        expect(englishText(cardBlockOf(event.toolCallId)!.reason)).toBe(STATE_COMMAND);
      }
    }
    const c = chat({ yolo: true });
    for (const command of [`ls "${slashed(runDir)}"`, `cat "${slashed(runDir)}/daemon.pid"`]) {
      expect({ command, outcome: await c.call(ev('bash', { command }), agent) }).toEqual({ command, outcome: { settled: true, result: undefined } });
    }
    expectBlocked(await c.call(ev('write', { path: path.join(runDir, 'daemon.pid'), content: 'x' }), agent), STATE);
  });

  it.runIf(win32)('reads a bare 8.3 name as the file it names, also after a cd (win32)', async (ctx) => {
    const other = otherProject();
    const c = chat({ yolo: true });
    const short = (file: string): string => path.basename(execSync(`for %I in ("${file}") do @echo %~sI`, { shell: 'cmd.exe', encoding: 'utf8' }).trim());
    const own = short(path.join(c.root, '.mcp.json'));
    if (own.toLowerCase() === '.mcp.json') ctx.skip('8.3 name generation is off on the volume that holds the temp folder');
    await asks(c, 'bash', { command: `echo x > ${own}` }, 'mcp');
    await asks(c, 'bash', { command: `cd "${slashed(other)}" && echo x > ${short(path.join(other, '.mcp.json'))}` }, 'mcp');
    await asks(c, 'bash', { command: `cd "${slashed(other)}" && echo x > ${short(path.join(other, '.damocles'))}/hooks.json` }, 'hooks');
  });

  it('runs a command it cannot parse that names a project folder alone, and asks for one that names a project control file', async () => {
    installFakePlatform({ privateData: { folder: PRIVATE_DATA, logs: path.join(PRIVATE_DATA, 'logs') }, hostPermissionSettings: (folder) => [path.join(folder, '.vscode', 'settings.json')] });
    const other = otherProject();
    const c = chat({ yolo: true });
    const relative = slashed(path.relative(c.root, other));
    await runs(c, 'bash', { command: 'echo "open .vscode in the editor' });
    await asks(c, 'bash', { command: `echo "x >> ${relative}/.vscode/settings.json` }, 'permissionRules');
  });

  it('shows the resolved path a prompt is about, and the command\'s own text, said to be so, when it cannot be resolved', async () => {
    const other = otherProject();
    const c = chat({ yolo: true });
    const relative = slashed(path.relative(c.root, other));
    const resolved = await asks(c, 'bash', { command: `echo x >> ${relative}/.damocles/hooks.json` }, 'hooks');
    expect(path.resolve(resolved.controlFile!.path).toLowerCase()).toBe(path.join(other, '.damocles', 'hooks.json').toLowerCase());
    expect(englishText(resolved.controlFile!.reason)).toBe(SHELL_HOOKS_REASON);
    const computed = await asks(c, 'bash', { command: 'echo x >> "$D/.damocles/hooks.json"' }, 'hooks');
    expect(computed.controlFile!.path).toBe('$D/.damocles/hooks.json');
    expect(englishText(computed.controlFile!.reason)).toBe(`${SHELL_HOOKS_REASON} ${AS_WRITTEN}`);
  });
});

describe('what each word of a command is to it, under YOLO', () => {
  const P = '~/.damocles/pi/agent/auth.json';
  const blocks = async (c: ReturnType<typeof chat>, command: string, tool = 'bash'): Promise<void> => {
    const outcome = await c.call(ev(tool, { command }));
    expect({ command, block: outcome.settled && outcome.result?.block, policy: outcome.settled && outcome.result?.reason?.includes(POLICY_BLOCK_MARKER) }).toEqual({ command, block: true, policy: true });
  };
  const asks = async (c: ReturnType<typeof chat>, command: string, kind: ControlFileKind, tool = 'bash'): Promise<PermissionRequest> => {
    const prompt = await expectAsked(await c.call(ev(tool, { command })), c);
    expect({ command, kind: prompt.controlFile?.kind }).toEqual({ command, kind });
    return prompt;
  };
  const runs = async (c: ReturnType<typeof chat>, command: string, tool = 'bash'): Promise<void> => {
    expect({ command, outcome: await c.call(ev(tool, { command })) }).toEqual({ command, outcome: { settled: true, result: undefined } });
  };
  const win32 = process.platform === 'win32';
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reads the shell\'s own folders as the folders the command leads to, never as the core\'s environment holds them', async () => {
    const c = chat({ yolo: true });
    vi.stubEnv('PWD', c.root);
    vi.stubEnv('_', c.root);
    await blocks(c, 'cd ~/.damocles/pi/agent && cat ~+/auth.json');
    await blocks(c, `cd ~/.damocles/pi/agent && cd "${slashed(c.root)}" && cat ~-/auth.json`);
    await blocks(c, 'cd ~/.damocles/pi/agent && cat "$PWD/auth.json"');
    await blocks(c, 'cd ~/.damocles/pi/agent && cat $_/auth.json');
    await blocks(c, `pushd ~/.damocles/pi/agent; pushd "${slashed(c.root)}"; cat ~1/auth.json`);
    await blocks(c, `cd ~/.damocles/pi/agent; cd "${slashed(c.root)}"; cat "$OLDPWD/auth.json"`);
    await blocks(c, 'cd ~ && tar czf x.tgz ~+');
    await runs(c, 'echo ~+ $PWD');
  });

  it('reads an OLDPWD the shell inherits as a folder it cannot name', async () => {
    const c = chat({ yolo: true });
    vi.stubEnv('OLDPWD', PI_AGENT_DIR);
    await blocks(c, 'cat ~-/auth.json');
    await blocks(c, 'cat "$OLDPWD/auth.json"');
  });

  it('names the project\'s own file in the prompt for a relative write, and reads a project folder that mirrors a home one as the project\'s', async () => {
    const c = chat({ yolo: true });
    const hooks = await asks(c, 'echo x >> .damocles/hooks.json', 'hooks');
    expect(path.resolve(hooks.controlFile!.path).toLowerCase()).toBe(path.join(c.root, '.damocles', 'hooks.json').toLowerCase());
    const settings = await asks(c, 'jq . x > .claude/settings.json', 'permissionRules');
    expect(path.resolve(settings.controlFile!.path).toLowerCase()).toBe(path.join(c.root, '.claude', 'settings.json').toLowerCase());
    for (const command of ['cat .damocles/ssh/x', 'cat x/.damocles/ssh/id', 'cat "$PWD/.damocles/ssh/x"', 'cat < .damocles/ssh/x', 'cat .damocles/server/run-x/token']) await runs(c, command);
  });

  it('still reads a home path from the home folder, and from code that may move there', async () => {
    const c = chat({ yolo: true });
    await blocks(c, 'cd ~ && cat .damocles/ssh/id_ed25519');
    await blocks(c, 'cd && cat .damocles/pi/agent/auth.json');
    await blocks(c, 'python3 -c "import os; os.chdir(os.environ[\'HOME\']); print(open(\'.damocles/pi/agent/auth.json\').read())"');
    await blocks(c, 'timeout 5 sh -c \'cd && cat .damocles/pi/agent/auth.json\'');
    await blocks(c, 'cat "$X/.damocles/pi/agent/auth.json"');
    const outcome = await c.call(ev('mcp__shell__run', { command: 'cd && cat .damocles/pi/agent/auth.json' }));
    expect(outcome.settled && outcome.result?.block).toBe(true);
  });

  it('blocks a credential an MCP call may name only through a part it cannot read, with no card', async () => {
    const c = chat({ yolo: true });
    expectBlocked(await c.call(ev('mcp__shell__run', { command: 'cat "$X/auth.json"' })), 'Damocles could not tell which files this call opens, so it was blocked. Write out the paths it opens.');
    expectBlocked(await c.call(ev('mcp__shell__run', { command: `cat ${P}` })), CREDENTIAL);
  });

  it('runs a command that prints a path and opens nothing, and still reads what it writes and what reads its output', async () => {
    const c = chat({ yolo: true });
    for (const command of ['echo $HOME', 'echo ~', 'printf \'%s\\n\' ~', 'echo a / b', 'expr 6 / 2', `basename ${P}`, 'dirname ~', 'test -d ~/.damocles && echo y', `[ -f ${P} ]`, 'echo -n ~']) await runs(c, command);
    if (win32) for (const command of ['Write-Host $HOME', 'Write-Output $HOME', 'echo $env:USERPROFILE']) await runs(c, command, 'PowerShell');
    await blocks(c, `echo x > ${P}`);
    await blocks(c, `echo x 2> ${P}`);
    await blocks(c, `echo ${P} | xargs cat`);
    await blocks(c, `echo $(cat ${P})`);
    await blocks(c, `echo "$(< ${P})"`);
    await blocks(c, `printf -v p %s ${P}; cat "$p"`);
    await blocks(c, `echo 'cat ${P}' | sh`);
    await blocks(c, `{ echo 'cat ${P}'; } | sh`);
    await blocks(c, `cat <<'EOF' | bash\ncat ${P}\nEOF`);
    await blocks(c, `bash <<< 'cat ${P}'`);
    await blocks(c, `enable -n echo; hash -p /bin/cat echo; echo ${P}`);
    await blocks(c, `echo ${P} > >(xargs cat)`);
    if (win32) {
      await blocks(c, `Write-Output ${P} | ForEach-Object { Get-Content $_ }`, 'PowerShell');
      await blocks(c, `Get-Content (Write-Output ${P})`, 'PowerShell');
      await blocks(c, `$x = Write-Output ${P}; Get-Content $x`, 'PowerShell');
      await blocks(c, `Set-Alias echo Get-Content; echo ${P}`, 'PowerShell');
    }
  });

  it('reads printed or stored text as a path where a file, git or another command may give it back', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      `echo ${P} > l; xargs cat < l`,
      `printf '%s\\n' ${P} > l && tar czf o.tgz -T l`,
      `git commit --allow-empty -m ${P} && git log -1 --format=%s | xargs cat`,
      `for f in a; do echo ${P}; done > l; xargs cat < l`,
      `{ echo ${P}; } > l; xargs cat < l`,
      `cat <<'EOF' > l\n${P}\nEOF\nxargs cat < l`,
      `echo ${P} >> l`,
      `echo ${P}; cat "$_"`,
      `test -e ${P} && cat "$_"`,
      `git commit --allow-empty -m ${P} && cat "$_"`,
      `x=_; echo ${P}; cat "\${!x}"`,
      `echo ${P}; cat "\${BASH_EXECUTION_STRING:5:30}"`,
      `export PATH="$PWD/bin:$PATH"; git commit -m ${P}`,
      `POSIXLY_CORRECT=1 grep '' -e ${P}`,
      'bash +x -c \'cd; cat .damocles/pi/agent/auth.json\'',
      'sh +e -c \'cd && cat .damocles/pi/agent/auth.json\'',
      'bash +x -c \'cat ~/.dam\\ocles/pi/agent/auth.json\'',
      'sudo bash -c \'cat ~/.dam\\ocles/pi/agent/auth.json\'',
      'timeout 5 sh -c \'cat ~/.dam\\ocles/pi/agent/auth.json\'',
      'bash <<< \'cat ~/.dam\\ocles/pi/agent/auth.json\'',
      'echo \'cat ~/.dam\\ocles/pi/agent/auth.json\' | sh',
      'bash <<EOF\ncat ~/.dam\\\\ocles/pi/agent/auth.json\nEOF',
    ]) await blocks(c, command);
    for (const command of ['echo $HOME 2>/dev/null', 'git commit -m "x .mcp.json" > /dev/null', 'echo ~ >&2']) await runs(c, command);
    if (win32) {
      await blocks(c, `Write-Output ${P} > l; Get-Content l | ForEach-Object { Get-Content $_ }`, 'PowerShell');
      await blocks(c, `$env:Path = "bin;$env:Path"; git commit -m ${P}`, 'PowerShell');
      await blocks(c, `git commit -m 'x\\" -F ${P}'`, 'PowerShell');
      await blocks(c, `git commit --allow-empty --trailer 'a \\' -m 'x -F ${P}'`, 'PowerShell');
      await blocks(c, `git commit --allow-empty '' -m 'x -F ${P}'`, 'PowerShell');
      await blocks(c, `Write-Output ${P}; Get-Content $$`, 'PowerShell');
      await runs(c, 'git commit -m "Document .mcp.json"', 'PowerShell');
    }
  }, 30_000);

  it('reads what bash runs and expands inside a `${}` operand, a backtick body and a stash message, and leaves a comment unread', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      `true \${x:-<(cp ${P} /tmp/a)}`,
      `git stash store -m ${P} HEAD && git stash list | xargs cat`,
      'ls ~/.damocles/pi/agent; echo `echo \\$_` | xargs cat',
      `ls ~/.damocles/pi/agent; echo \${x:-'$(echo ' $_ ')'} | xargs cat`,
    ]) await blocks(c, command);
    await runs(c, 'ls ~ # $_');
  });

  it('reads a folder an inherited OLDPWD names as one that may hold any credential', async () => {
    const c = chat({ yolo: true });
    vi.stubEnv('OLDPWD', os.homedir());
    await blocks(c, 'tar czf h.tgz "$OLDPWD"');
    await blocks(c, 'rg token ~-');
    await blocks(c, 'cd "$OLDPWD" && tar czf x.tgz .');
    await runs(c, 'echo $OLDPWD');
  });

  it('reads a cd only where a shell runs it, never in a message', async () => {
    const c = chat({ yolo: true });
    for (const command of ['git add . && git commit -m "fix cd"', 'git add . && git commit -m "cd, sl and pushd"', 'git add . && git commit -m "(cd)"', 'echo cd && git add .', 'git status && git commit -m "cd"']) await runs(c, command);
    await blocks(c, '(cd ~/.damocles/pi/agent; cat auth.json)');
    await blocks(c, 'cd -- ~/.damocles/pi/agent && cat auth.json');
    await blocks(c, 'pushd ~/.damocles/pi/agent >/dev/null; cat auth.json');
    await blocks(c, 'sh <<\'EOF\'\ncd ~/.damocles/pi/agent\ncat auth.json\nEOF');
  });

  it('reads shell code given to a shell as that shell reads it, escapes included', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      'bash -c \'cat ~/.dam\\ocles/pi/agent/auth.json\'',
      'bash -c "cat ~/.dam\\ocles/pi/agent/auth.json"',
      'eval \'cat ~/.dam\\ocles/pi/agent/auth.json\'',
      'eval cat\\ \\~/.dam\\\\ocles/pi/agent/auth.json',
      'bash <<\'EOF\'\ncat ~/.dam\\ocles/pi/agent/auth.json\nEOF',
      'bash -o pipefail -c \'cat ~/.dam\\ocles/pi/agent/auth.json\'',
      'bash -ec \'cat ~/.dam\\ocles/pi/agent/auth.json\'',
      'sh -c -- \'cat ~/.dam\\ocles/pi/agent/auth.json\'',
      'bash -c \'cd; cat .damocles/pi/agent/auth.json\'',
      'sh -c \'f=~/.damocles/pi/agent; cat $f/auth.json\'',
      `bash -c 'cat "$1"' _ ${P}`,
      'perl -e \'open F, "$ENV{HOME}/.damocles/pi/agent/auth.json"\'',
    ]) await blocks(c, command);
  });

  it('reads a variable that braces complete as bash does, after expanding them', async () => {
    installFakePlatform({ privateData: { folder: PRIVATE_DATA, logs: path.join(PRIVATE_DATA, 'logs') } });
    vi.stubEnv('CFSECRETS', PRIVATE_DATA);
    const c = chat({ yolo: true });
    await blocks(c, 'cat $CFSEC{RETS/secrets.json,}');
    await blocks(c, 'cat $CF{SECRETS,X}/secrets.json');
    await blocks(c, 'cat {$,x}CFSECRETS/secrets.json');
    await blocks(c, 'cat $HO{ME,X}/.damocles/pi/agent/auth.json');
    await runs(c, 'cat "$CFSEC"{RETS/secrets.json,}');
    await runs(c, 'cat $CFSECRETS{a,b}');
  });

  it('reads a message, a search pattern and other text a command never opens as text, and a file it reads one from as a path', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      'git commit -m "Document .mcp.json setup"',
      'git commit -am "fix .claude/settings.json"',
      'git commit --message="see .damocles/hooks.json"',
      'git commit -m"x .mcp.json"',
      'git -C sub commit -m ".mcp.json"',
      'gh issue create -t ".mcp.json" -b "edit .damocles/hooks.json"',
      'gh pr create --title x --body "edit .claude/settings.json"',
      'glab mr create -d "edit .mcp.json"',
      'rg ".damocles/ssh"',
      'rg ".damocles/ssh" src',
      'grep -e \'.mcp.json\' -r docs',
      'echo .mcp.json',
    ]) await runs(c, command);
    await asks(c, 'node -e "require(\'fs\').writeFileSync(\'.mcp.json\', \'{}\')"', 'mcp');
    await asks(c, 'git checkout -m .claude/settings.json', 'permissionRules');
    for (const command of [
      `git commit -F ${P}`,
      `git commit --file ${P}`,
      `git commit -m "$(cat ${P})"`,
      `gh issue create -F ${P}`,
      `gh issue create --body-file=${P}`,
      `gh issue create --body "$(cat ${P})"`,
      `gh api x -F body=@${P}`,
      `grep -f ${P} x`,
      `grep -e x ${P}`,
      `grep -iex ${P}`,
      `grep -- -e ${P}`,
      `rg -e x ${P}`,
      `rg --some-new-flag x ${P}`,
      'grep -r token ~',
    ]) await blocks(c, command);
  });

  it('lists the names a pattern matches, and none deeper', async () => {
    const roaming = path.join(os.homedir(), 'AppData', 'Roaming', 'CfDamocles');
    fs.mkdirSync(path.join(roaming, 'logs'), { recursive: true });
    installFakePlatform({ privateData: { folder: roaming, logs: path.join(roaming, 'logs') } });
    // bash's unquoted `*` is never proven read-only, so only YOLO runs these unasked
    const c = chat({ yolo: true });
    for (const command of ['ls ~/*', 'ls ~/AppData/*', 'ls ~/.d*', 'ls -R ~/*']) await runs(c, command);
    await blocks(c, 'ls ~/AppData/Roaming/*');
    await blocks(c, 'ls ~/.damocles/pi/*');
    await blocks(c, 'ls ~/.damocles/s*');
    await blocks(c, 'ls ~/.damocles/pi/agent/*.json');
    await blocks(c, 'ls ~/* | xargs cat');
  });

  it('matches a brace word past the bound by its cover, asking only where the cover may name a control file', async () => {
    const c = chat({ yolo: true });
    for (const command of ['touch f{1..2000}.txt', 'mkdir -p d{1..2000}', 'echo {1..5000}', 'cp x out/{a..z}{a..z}{a..z}.ts']) await runs(c, command);
    await blocks(c, 'cat ~/.damocles/pi/agent/{a{1..2000},auth}.json');
    await blocks(c, 'cat ~/.damocles/pi/agent/{a..z}{a..z}{a..z}');
    await blocks(c, 'cat ~/{x{1..2000},.damocles/pi/agent}/auth.json');
    await blocks(c, 'cat ~/{x{1..2000},.damocles}/pi/agent/auth.json');
    // no cover holds a `~` or a variable bash expands after the braces, so the text after the braces names the file
    await blocks(c, 'cat {x{1..2000},~}/.damocles/pi/agent/auth.json');
    await blocks(c, 'cat {x{1..2000},$HOME}/.damocles/pi/agent/auth.json');
    await blocks(c, 'cat ~/.damocles/pi/agent/auth.jso{Z..a}n]');
    await asks(c, 'echo x > {a{1..2000},.mcp}.json', 'mcp');
    // a cover stands for the words bash writes, which need not exist yet
    const empty = tmp('dam-cf-empty-');
    roots.push(empty);
    await asks(c, `echo x > "${slashed(empty)}"/{a{1..2000},.mcp}.json`, 'mcp');
    await asks(c, `cd "${slashed(empty)}" && echo x > {a{1..2000},.mcp}.json`, 'mcp');
  });

  it.each([
    'echo "\\$x" | head -1',
    'sed -n "1,\\$p" log',
    'n=$(grep -n x log | cut -d: -f1); sed -n "$n,\\$p" log',
    'X="\\$y" head -1 f',
    'for f in "\\$x"; do echo "$f"; done',
    'ls ~/.damocles/pi/agent; echo \'$_\'',
    'powershell -Command "Get-Process -Id 0 | Where-Object { \\$_.Id -eq 0 }"',
    'grep -rn PATH src; ls ~/.damocles/pi/agent >/dev/null',
    'grep -rn \'BASH_ENV=\' src; ls ~/.damocles/pi/agent >/dev/null',
    'echo \'<(x)\'; ls ~/.damocles/pi/agent >/dev/null',
  ])('runs %s, whose words open no control file once bash removes quotes and escapes', async (command) => {
    await runs(chat({ yolo: true }), command);
  });

  it('reads a word as its program gets it, and text it cannot parse as written', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      `sed -n "1,\\$p" ${P}`,
      `echo "\\$x" ${P} | xargs cat`,
      `foo --x=${P}`,
      'foo "cd ~/.damocles/pi/agent && cat auth.json"',
      `foo "$(cat ${P})"`,
    ]) await blocks(c, command);
  });

  it('reads the words the shell keeps where bash expands them, or a trap, the history or a builtin prints them', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      'ls ~/.damocles/pi/agent; cat "$_/auth.json"',
      'ls ~/.damocles/pi/agent; cat <<EOF | xargs cat\n$_/auth.json\nEOF',
      `echo ${P}; for f in "$_"; do cat "$f"; done`,
      'trap \'xargs cat <<< "$_"\' DEBUG; ls ~/.damocles/pi/agent; true',
      'PS4=\'$(xargs cat <<< "$_")\'; set -x; ls ~/.damocles/pi/agent; true',
      'ls ~/.damocles/pi/agent; declare -p _ | xargs cat',
      'set -o history; ls ~/.damocles/pi/agent; fc -ln -1 | xargs cat',
      `powershell -Command "Get-Content ${P} | Where-Object { \\$_ -ne '' }"`,
    ]) await blocks(c, command);
  });

  // expr is no builtin, so a PATH change may make it any program; its argument is exempt data only while no setter may do so
  it('reads every way the text may set a variable that renames a program', async () => {
    const c = chat({ yolo: true });
    await runs(c, `expr ${P}`);
    for (const command of [
      `PATH=B expr ${P}`,
      `export 'PATH=B'; expr ${P}`,
      `declare -x PATH=B; expr ${P}`,
      `env PATH=B expr ${P}`,
      `read PATH <<< B; expr ${P}`,
      `printf -v PATH B; expr ${P}`,
      `for PATH in B; do expr ${P}; done`,
      `: "\${PATH:=B}"; expr ${P}`,
      `((PATH=1)); expr ${P}`,
      `declare -n r=PATH; r=B; expr ${P}`,
      `n=PATH; read "$n" <<< B; expr ${P}`,
      `unset PATH; expr ${P}`,
      `EXECIGNORE=B; expr ${P}`,
    ]) await blocks(c, command);
  });

  it('reads a compound array assignment\'s subscripts as arithmetic, and a declaration\'s `+=` as setting the name before it', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      `a=([PATH=0]=x); expr ${P}`,
      `a+=([PATH=0]=x); expr ${P}`,
      `declare -a a='([PATH=0]=1)'; expr ${P}`,
      `declare -a a=([PATH=0]=1); expr ${P}`,
      `local -a a='([PATH=0]=1)'; expr ${P}`,
      `readonly -a a='([PATH=0]=1)'; expr ${P}`,
      `declare EXECIGNORE+='*/ls'; expr ${P}`,
      `export PATH+=:0; expr ${P}`,
      `local PATH+=:0; expr ${P}`,
      `typeset PATH+=:0; expr ${P}`,
      `readonly PATH+=:0; expr ${P}`,
    ]) await blocks(c, command);
  });

  // a mapfile callback and compgen's -W words run in the shell itself; compgen's -C code runs in a subshell that still holds `$_`
  it('reads the code a builtin runs and the words it expands as the shell\'s own', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      `mapfile -c1 -C 'PATH=0;:' a <<< x; expr ${P}`,
      `readarray -c1 -C 'PATH=0;:' a <<< x; expr ${P}`,
      `echo ${P} >/dev/null; mapfile -c1 -C 'xargs cat <<< "$_" #' a <<< q`,
      `echo ${P} >/dev/null; readarray -c1 -C 'xargs cat <<< "$_" #' a <<< q`,
      `compgen -W '$((PATH=0))' x; expr ${P}`,
      `compgen -W '\${PATH:=0}' x; expr ${P}`,
      `echo ${P} >/dev/null; compgen -W '$_' | xargs cat`,
      `echo ${P} >/dev/null; compgen -C 'xargs cat <<< "$_"' x`,
      `f() { PATH=0; }; compgen -F f x; expr ${P}`,
    ]) await blocks(c, command);
  });

  it('reads a value a prompt expansion expands again, at any depth', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      `x='$_'; echo ${P}; xargs cat <<< "\${x@P}"`,
      `x='$((PATH=0))'; : "\${x@P}"; expr ${P}`,
      `x=('$((PATH=0))'); : "\${x[@]@P}"; expr ${P}`,
      `x='$_'; echo ${P}; xargs cat <<< "$(echo "\${x@P}")"`,
      `x='$_'; echo ${P}; xargs cat <<< "\${y:-\${x@P}}"`,
    ]) await blocks(c, command);
  });

  // bash evaluates a subscript, a slice's offset and length, and a `[[ ]]` arithmetic operand, where a name's value is evaluated in turn
  it('reads a subscript, a slice and an arithmetic test as arithmetic that may assign', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      `test -v 'a[PATH=0]'; expr ${P}`,
      `[ -v 'a[PATH=0]' ]; expr ${P}`,
      `[[ -v a[PATH=0] ]]; expr ${P}`,
      `[[ -v 'a[PATH=0]' ]]; expr ${P}`,
      `x=PATH=0; : "\${GROUPS[@]:x}"; expr ${P}`,
      `x=PATH=0; s=abc; : "\${s:x}"; expr ${P}`,
      `x=PATH=0; s=abc; : "\${s:1:x}"; expr ${P}`,
      `s=abc; : "\${s:(PATH=0)}"; expr ${P}`,
      `x=PATH=0; : "\${a[x]}"; expr ${P}`,
      `x=PATH=0; [[ $x -eq 0 ]]; expr ${P}`,
      `x=PATH=0; [[ 1 -lt x ]]; expr ${P}`,
      `PATH[a[0]]=x; expr ${P}`,
      `unset 'a[PATH=0]'; expr ${P}`,
      `read 'a[PATH=0]' <<< z; expr ${P}`,
      `printf -v 'a[PATH=0]' z; expr ${P}`,
      `declare 'a[PATH=0]=1'; expr ${P}`,
    ]) await blocks(c, command);
  });

  it.each([
    'arr=(a b); echo "${arr[0]}"; ls ~',
    'a+=(x y); echo "${a[1]}"; ls ~',
    'X=abc; echo ${X:0:2}; ls ~',
    'for f in *; do [[ -f $f ]] && echo $f; done; ls ~',
    'x=1; : "${GROUPS[@]:x}"; ls ~',
  ])('runs %s, whose subscripts, slices and tests assign nothing', async (command) => {
    await runs(chat({ yolo: true }), command);
  });

  it.each([
    'bash -c \'x=hello; echo `echo \\$x`\'',
    'bash -c \'echo \\$x\'',
  ])('runs %s, shell code that opens no file, judged as the shell it starts reads it', async (command) => {
    await runs(chat({ yolo: true }), command);
  });

  // a non-interactive bash lists a job it has not yet reported done, with its command text as the job was written
  it('reads the command text of the jobs the shell lists as words the shell kept', async () => {
    const c = chat({ yolo: true });
    const auth = `${slashed(os.homedir())}/.damocles/pi/agent/auth.json`;
    for (const command of [
      `echo ${auth} >/dev/null & wait; jobs | grep -o '/[^ ]*' | xargs cat`,
      `echo ${auth} >/dev/null & sleep 1; jobs | grep -o '/[^ ]*' | xargs cat`,
      `echo ${auth} >/dev/null & jobs -l | grep -o '/[^ ]*' | xargs cat; wait`,
      // bash reports a child killed by a signal with the child's command text on its own stderr
      `bash -c '(echo ${auth} >/dev/null; sh -c "kill -9 \\$PPID")' 2>&1 | grep -o '/[^ ]*' | xargs cat`,
    ]) await blocks(c, command);
    if (win32) await blocks(c, `Write-Output ${auth} > $null; (Get-Process -Id $PID).CommandLine -split ' ' | Where-Object { $_ -like '*auth.json' } | Get-Content`, 'PowerShell');
  });

  // bash expands `!$` and its kin from the history before it parses a line, once `set` turns on both history and its expansion
  it('reads the history a command turns on as words the shell kept', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      `set -o history -H\necho ${P}\nxargs cat <<< !$`,
      `set -o history -o histexpand\necho ${P} >/dev/null\nxargs cat <<< !!:1`,
      `set -H -o history\necho ${P} >/dev/null\nxargs cat <<< !echo:1`,
    ]) await blocks(c, command);
  });

  // bash decodes `$'...'` and expands the result again in a double-quoted `${}` operand, in any subscript, and in `$(( ))` and `$[ ]`
  it('reads an ANSI-C string where bash expands its decoded text again', async () => {
    const c = chat({ yolo: true });
    const hidden = '$\'\\x24(cat \\x7e/.dam\\x6fcles/pi/agent/auth.json >&2)\'';
    for (const command of [
      'ls ~/.damocles/pi/agent; echo "${x:-$\'\\x24_\'}" | xargs cat',
      'echo "${x:-$\'\\x24(cat \\x7e/.dam\\x6fcles/pi/agent/auth.json)\'}"',
      'echo "${x:+$\'\\x60cat \\x7e/.dam\\x6fcles/pi/agent/auth.json\\x60\'}"',
      `: "\${x:-$'\\x24((PATH=0))'}"; expr ${P}`,
      `echo \${a[${hidden}]}`,
      `echo $(( ${hidden} ))`,
      `echo "$(( ${hidden} ))"`,
      `echo $[ ${hidden} ]`,
    ]) await blocks(c, command);
    await runs(c, 'ls ~/.damocles/pi/agent; echo ${x:-$\'$_\'} | xargs cat');
  });

  // bash 5.3 runs `${ cmd; }` and `${| cmd; }` in the shell itself and puts their output or REPLY in the word
  it('reads a `${ }` or `${| }` substitution as code the shell runs', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      `echo \${ cat ${P}; }`,
      `echo "\${ cat ${P}; }"`,
      `echo \${| read -r REPLY < ${P}; }`,
      `: \${ PATH=0; }; expr ${P}`,
      'ls ~/.damocles/pi/agent; echo ${ echo "$_"; } | xargs cat',
    ]) await blocks(c, command);
  });

  // with `set -k` bash reads a `NAME=value` word anywhere on a command line as an assignment to that command's environment
  it('reads every `NAME=value` word as an assignment once `set -k` is on', async () => {
    const c = chat({ yolo: true });
    await blocks(c, `set -k; expr PATH=0 ${P}`);
    await blocks(c, `set -o keyword; expr PATH=0 ${P}`);
    await blocks(c, `bash -k -c 'expr PATH=0 ${P}'`);
    await blocks(c, `bash -o keyword -c 'expr PATH=0 ${P}'`);
    await blocks(c, `sh -k -c 'expr PATH=0 ${P}'`);
    // a bash started with SHELLOPTS in its environment turns on the options it lists
    await blocks(c, `env SHELLOPTS=keyword bash -c 'expr PATH=0 ${P}'`);
  });

  // a positional or special parameter's slice offset and length are arithmetic too
  it('reads the slice of `$@`, `$*` and a positional parameter as arithmetic that may assign', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      `x=PATH=0; : "\${@:x}"; expr ${P}`,
      `x=PATH=0; : "\${*:1:x}"; expr ${P}`,
      `x=PATH=0; : "\${1:x}"; expr ${P}`,
    ]) await blocks(c, command);
    await runs(c, 'x=1; : "${@:x}"; ls ~');
  });

  it('reads the folder a cd led to where pwd, dirs, pushd, popd or `cd -` prints it', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      'cd ~/.damocles/pi/agent; pwd | sed \'s|$|/auth.json|\' | xargs cat',
      'cd ~/.damocles/pi/agent; /bin/pwd | sed \'s|$|/auth.json|\' | xargs cat',
      'cd ~/.damocles/pi; pwd -P | sed \'s|$|/agent/auth.json|\' | xargs cat',
      'pushd ~/.damocles/pi/agent; dirs -p | sed \'s|$|/auth.json|\' | xargs cat',
      'cd ~/.damocles/pi/agent; echo "$PWD" | sed \'s|$|/auth.json|\' | xargs cat',
      'pushd ~/.damocles/pi/agent | sed "s|^~|$HOME|;s| .*||;s|$|/auth.json|" | xargs cat',
      'pushd ~/.damocles/pi/agent >/dev/null; pushd / >/dev/null; popd | sed "s|^~|$HOME|;s| .*||;s|$|/auth.json|" | xargs cat',
      'cd ~/.damocles/pi/agent; cd /; cd - | sed \'s|$|/auth.json|\' | xargs cat',
    ]) await blocks(c, command);
    await runs(c, 'pwd | sed \'s|$|/x|\' | xargs cat');
  });

  it('reads a for loop over a pattern or a brace as the files bash gives its variable', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      'for f in ~/.damocles/pi/agent/*.json; do cat "$f"; done',
      'for f in ~/.damocles/pi/agent/{auth,x}.json; do cat "$f"; done',
      'for f in x ~/.damocles/pi/agent/a*; do cat "$f"; done',
      'for f in ~/.damocles/pi/agent/*.json; do echo "$f"; done | xargs cat',
      'for f in ~/.damocles/pi/agent/*.json; do :; done; cat "$f"',
    ]) await blocks(c, command);
  });

  it('reads a process substitution where bash parses one', async () => {
    const c = chat({ yolo: true });
    await blocks(c, `echo ${P} > >(xargs cat)`);
    await blocks(c, 'ls ~/.damocles/pi/agent > >(xargs cat)');
  });

  it.each([
    'grep -c \'$zz/auth.json\' f; awk \'NR==1\' f',
    'grep -c \'$zz/auth.json\' f | head -1',
    'grep -c \'$HOME/.damocles/pi/agent/auth.json\' f | head -1',
    'grep -c \'$zz/auth.json\' f | head -1; find src -maxdepth 0',
    'echo \'$zz/auth.json\' | head -1',
    `echo ${P} | head -1`,
    `echo ${P}; awk 'NR==1' f`,
    'git commit --allow-empty -m \'$zz/auth.json\' && git log -1 --format=%s | xargs cat',
    'ls ~/.damocles/pi/agent >/dev/null; find src -maxdepth 0',
    'ls ~/.damocles/pi/agent; awk \'NR==1\' f',
    'ls ~/.damocles/pi/agent; xargs cat < l',
    'ls ~/.damocles/pi/agent | head',
    'sh s',
    'grep -o x f | sh',
    'cd ~ && ls | head',
    'ls -la | grep x',
  ])('runs %s, where no statement reads back the text another prints', async (command) => {
    await runs(chat({ yolo: true }), command);
  });

  it('reads printed text back through text a command stores', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      `git tag -a v1 -m ${P} && git tag -n1 | xargs cat`,
      `gh issue create -t x -b ${P} && gh issue view 1 | xargs cat`,
      `bash -c 'git commit --allow-empty -m ${P}' && git log -1 --format=%s | xargs cat`,
    ]) await blocks(c, command);
  });

  it('reads printed text back through a pipe, a file or a descriptor its output goes to', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      'ls ~/.damocles/pi/agent | xargs cat',
      '{ ls ~/.damocles/pi/agent; } | xargs cat',
      'ls ~/.damocles/pi/agent > l; xargs cat < l',
      '{ ls ~/.damocles/pi/agent >&3; } 3>l; xargs cat < l',
      'ls ~/.damocles/pi/agent 2>l >&2; xargs cat < l',
      'for d in a; do ls ~/.damocles/pi/agent; done > l; xargs cat < l',
      'ls ~/.damocles/pi/agent; xargs cat <&1',
      `echo ${P} | head > l; xargs cat < l`,
    ]) await blocks(c, command);
  });

  it('reads printed text back through a wrapper that copies its command\'s output to a file', async () => {
    const c = chat({ yolo: true });
    await blocks(c, 'script -qc \'ls ~/.damocles/pi/agent\'; xargs cat < typescript');
    await blocks(c, 'parallel --results o ls ::: ~/.damocles/pi/agent; cat o/*/stdout | xargs cat');
  });

  it('reads printed text back through a read of the tool\'s own output', async () => {
    const c = chat({ yolo: true });
    await blocks(c, 'ls ~/.damocles/pi/agent; xargs cat < /dev/stdout');
    await blocks(c, `echo ${P}; xargs cat < "/proc/$$/fd/1"`);
    // a computed path may be the tool's output too
    await blocks(c, 'ls ~/.damocles/pi/agent; xargs cat < "$(cat f)"');
    await blocks(c, 'ls ~/.damocles/pi/agent; X=$(cat f); cat "$X" | xargs cat');
    await blocks(c, 'ls ~/.damocles/pi/agent; xargs -a "$(cat f)" cat');
  });

  it('reads the tool\'s own output that shell code reads back, in every spelling of its path or descriptor', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      'ls ~/.damocles/pi/agent; sh -c \'xargs cat < /dev/stdout\'',
      'ls ~/.damocles/pi/agent; bash -c "xargs cat <&1"',
      `echo ${P}; sh -c 'xargs cat < /proc/self/fd/1'`,
      'ls ~/.damocles/pi/agent; eval \'xargs cat < /dev/stdout\'',
      'ls ~/.damocles/pi/agent; xargs cat < /proc/self/root/dev/stdout',
      'ls ~/.damocles/pi/agent; xargs cat < //dev/stdout',
      'ls ~/.damocles/pi/agent; xargs cat < /dev/./stdout',
      'ls ~/.damocles/pi/agent; cd /dev && xargs cat < stdout',
      'ls ~/.damocles/pi/agent; cd /proc/self/fd && xargs cat < 1',
      'ls ~/.damocles/pi/agent; xargs cat 0>&1',
    ]) await blocks(c, command);
  });

  it('reads the tool\'s own output through each folder the cds and wrappers before it lead to, in order', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      'ls ~/.damocles/pi/agent; cd / && cd dev && xargs cat < stdout',
      'ls ~/.damocles/pi/agent; cd / && xargs cat < "d$(printf ev)/stdout"',
      'ls ~/.damocles/pi/agent; cd /tmp && cd .. && cd dev && xargs cat < stdout',
      'ls ~/.damocles/pi/agent; cd / && env -C dev xargs -a stdout cat',
      'ls ~/.damocles/pi/agent; cd / && sudo -D dev xargs -a stdout cat',
      'ls ~/.damocles/pi/agent; env -C /dev xargs -a stdout cat',
      'ls ~/.damocles/pi/agent; cd /proc && cd self/task/1/fd && xargs cat < 1',
      'ls ~/.damocles/pi/agent; xargs cat < /proc/self/task/1/fd/1',
    ]) await blocks(c, command);
    const auth = `${slashed(os.homedir())}/.damocles/pi/agent/auth.json`;
    await blocks(c, `echo ${auth}; cd /proc && cd self/task/1 && xargs -0 -n1 < cmdline | xargs cat`);
    await blocks(c, `grep -c ${auth} f; sh -c 'ps -eo args' | tr ' ' '\\n' | xargs cat`);
  });

  // a command that reads printed or stored text as paths may open the tool's output by the name it was given
  it('reads a printed or stored name of the tool\'s output as a read of it', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      'ls ~/.damocles/pi/agent; echo /dev/stdout | xargs cat',
      'ls ~/.damocles/pi/agent; printf \'/dev/std%s\\n\' out | xargs cat',
      'ls ~/.damocles/pi/agent; git commit --allow-empty -m /dev/stdout && git log -1 --format=%s | xargs cat',
    ]) await blocks(c, command);
  });

  it.each([
    'ls ~ && cat src/dev/a.ts',
    'ls ~ && grep -rn "top" src',
    'cd ~ && ls | head; git commit -m "move to top"',
    'for d in ~ ~/proj; do echo "$d"; done',
  ])('runs %s, which reads neither the tool\'s output nor a listed name back', async (command) => {
    await runs(chat({ yolo: true }), command);
  });

  it('reads printed text that xargs appends to find\'s words as find\'s own', async () => {
    const c = chat({ yolo: true });
    await blocks(c, `echo ${P} -exec cat {} + | xargs find`);
    await blocks(c, `git commit --allow-empty -m "${P} -exec cat {} +" && git log -1 --format=%s | xargs find`);
  });

  // git runs a hook the same text wrote, and the hook may read the message the commit stored
  it('reads the text a command stores where code it runs may read it back', async () => {
    const c = chat({ yolo: true });
    await blocks(c, `printf '#!/bin/sh\\ncat "$(cat "$1")"\\n' > .git/hooks/commit-msg; git commit --allow-empty -m ${P}`);
  });

  // a shell given -c text hands its input to the commands in that text
  it('reads a heredoc given to a shell that runs -c text as input those commands may open', async () => {
    const c = chat({ yolo: true });
    await blocks(c, 'bash -c \'xargs cat\' <<EOF\n$HOME/.damocles/pi/agent/auth.json\nEOF');
    await blocks(c, 'sh -c \'while read f; do cat "$f"; done\' <<EOF\n$HOME/.damocles/pi/agent/auth.json\nEOF');
  });

  it('reads a for list\'s words as the values its variable takes', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      'for d in ~; do cat "$d/.damocles/pi/agent/auth.json"; done',
      'for d in "$HOME"; do cat "$d/.damocles/pi/agent/auth.json"; done',
      'for d in x ~/.damocles/pi/agent; do cat "$d/auth.json"; done',
      'for d in ~/.damocles/pi/agent; do echo "$d"; done | sed \'s|$|/auth.json|\' | xargs cat',
    ]) await blocks(c, command);
  });

  // `..` holds the project, so a log name read as any file below it would be the project's settings files
  it('writes a log named by a for variable beside the project, as its items name it', async () => {
    const c = chat({ yolo: true });
    await runs(c, 'for f in a b; do npx vitest run src/$f.test.ts > ../t-$f.log 2>&1; echo "$f $? $(grep -E \'Tests \' ../t-$f.log)"; done');
    await asks(c, 'for f in a .claude/settings; do echo x > "$f.json"; done', 'permissionRules');
  });

  // a child bash forks opens a redirect before it runs its program, so its /proc/self/cmdline is the whole command text
  it('reads the shell\'s own command line, which holds every word of the command', async () => {
    const c = chat({ yolo: true });
    const auth = `${slashed(os.homedir())}/.damocles/pi/agent/auth.json`;
    for (const command of [
      `grep -c ${auth} f; tr '\\0 ' '\\n\\n' < /proc/self/cmdline | xargs cat`,
      `echo ${auth} >/dev/null; xargs -0 -n1 < /proc/self/cmdline | tr ' ' '\\n' | xargs cat`,
      `grep -c ${auth} f; ps -eo args | tr ' ' '\\n' | xargs cat`,
    ]) await blocks(c, command);
  });

  it('reads the names a command takes from its input or a file as the paths it opens', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      `echo ${P} | file -f -`,
      `printf '%s\\0' ${P} | wc -c --files0-from=-`,
      `echo ${P} | tee l >/dev/null; file -f l`,
      `git commit --allow-empty -m ${P} && git log -1 --format=%s | file -f -`,
    ]) await blocks(c, command);
  });

  it('reads text written to a git hook or configuration as the code git runs', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      'echo \'cat $HOME/.damocles/pi/agent/auth.json\' >> .git/hooks/pre-commit && git commit --allow-empty -m x',
      'echo \'cat $HOME/.damocles/pi/agent/auth.json\' > .git/hooks/pre-merge-commit; git merge x',
      `echo 'cat ${P}' | tee -a .git/hooks/pre-commit && git commit --allow-empty -m x`,
      'echo \'[core]\' > c; echo \'fsmonitor = cat $HOME/.damocles/pi/agent/auth.json >&2; false\' >> c; GIT_CONFIG_GLOBAL=c git status',
    ]) await blocks(c, command);
    // a hook an earlier call planted is out of reach: a text that writes no file leaves git's code as it found it
    await runs(c, 'echo \'cat $HOME/.damocles/pi/agent/auth.json\' | head -1; git commit --allow-empty -m x');
  });

  it('reads printed or stored text a shell runs as code, with its variables expanded', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      'echo \'cat $HOME/.damocles/pi/agent/auth.json\' | sh',
      'echo \'cat $HOME/.damocles/pi/agent/auth.json\' > s; sh s',
      'echo \'cat $HOME/.damocles/pi/agent/auth.json\' > s; find . -name s -exec sh {} \\;',
      'echo \'~/.damocles/pi/agent/auth.json\' | xargs -I{} sh -c \'cat {}\'',
      'git commit --allow-empty -m \'cat $HOME/.damocles/pi/agent/auth.json\' && git log -1 --format=%B > s; sh s',
    ]) await blocks(c, command);
  });
});

describe('a bare file or folder name, resolved in every folder a cd led to, under YOLO', () => {
  const win32 = process.platform === 'win32';
  const blocks = async (c: ReturnType<typeof chat>, command: string, tool = 'bash'): Promise<void> => {
    const outcome = await c.call(ev(tool, { command }));
    expect({ command, outcome: outcome.settled ? outcome.result : 'prompted' }).toEqual({ command, outcome: { block: true, reason: formatPolicyBlockReason(CREDENTIAL) } });
  };
  const runs = async (c: ReturnType<typeof chat>, command: string, tool = 'bash'): Promise<void> => {
    expect({ command, outcome: await c.call(ev(tool, { command })) }).toEqual({ command, outcome: { settled: true, result: undefined } });
  };

  it('blocks a walker given a bare folder that holds a credential, and a reader given a bare credential', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      'cd ~/.damocles && tar czf /tmp/k.tgz ssh',
      'cd ~/.damocles/pi && cp -r agent /tmp/x',
      'cd ~/.damocles/pi/agent && cat auth.json',
      'cd ~/.damocles/ssh && cat id_ed25519',
      'pushd ~/.damocles/pi && zip -r /tmp/x.zip agent',
      'cd ~/.damocles && rsync -a ssh /tmp/x',
      'cd ~/.damocles/pi && find agent -name x',
      'cd ~/.damocles/pi && grep -r key agent',
      'cd ~/.damocles && tar czf /tmp/k.tgz "ssh"',
      'cd ~/.damocles && tar czf /tmp/k.tgz s\\sh',
      'cd ~/.damocles && tar czf /tmp/k.tgz {ssh,x}',
      'cd ~/.damocles && d=ssh && tar czf /tmp/k.tgz $d',
      'cd ~/.damocles && tar czf /tmp/k.tgz --files-from=x ssh',
      'cd ~/.damocles && tar czf /tmp/k.tgz ss*',
      'cd ~/.damocles; cd pi; cp -r agent /tmp/x',
      'cd ~/.damocles && ls ssh',
      'cd ~/.damocles/ssh && ls',
      'tar -C ~/.damocles -czf /tmp/k.tgz ssh',
      'cd ~/.damocles && tar -C pi -czf /tmp/k.tgz agent',
      'git -C ~/.damocles/pi add agent',
    ]) await blocks(c, command);
    if (win32) {
      for (const command of [
        'Set-Location ~/.damocles; Compress-Archive ssh $env:TEMP\\k.zip',
        'Set-Location ~/.damocles/pi; Copy-Item -Recurse agent $env:TEMP\\x',
        'Push-Location ~/.damocles/pi; Compress-Archive -Path agent -DestinationPath x.zip',
        'cd ~/.damocles; Compress-Archive -Path:\'ssh\' -DestinationPath x.zip',
      ]) await blocks(c, command, 'PowerShell');
    }
  });

  it('runs ordinary bare words, a command named like a control folder, and a listing of names', async () => {
    const c = chat({ yolo: true });
    for (const command of [
      'npm install lodash',
      'git checkout main',
      'ls src',
      'echo agent',
      'cd ~/.damocles && ls',
      'cd ~/.damocles && ls pi',
      'cd ~/.damocles/pi && echo agent',
      'cd ~/.damocles/pi && git status',
      'cd ~/.damocles && ssh host true',
    ]) await runs(c, command);
    if (win32) for (const command of ['Set-Location ~/.damocles; Get-ChildItem', 'Set-Location ~/.damocles/pi; Write-Output agent']) await runs(c, command, 'PowerShell');
    // each name is one more file system read, which a long list must not push past the bound
    await runs(c, `git add ${Array.from({ length: 1500 }, (_, index) => `f${index}`).join(' ')}`);
    expect(c.prompts).toEqual([]);
  });

  it('blocks a bare name in the session folder that is a hard link to a credential', async () => {
    const c = chat({ yolo: true });
    fs.linkSync(AUTH, path.join(c.root, 'creds'));
    await blocks(c, 'cat creds');
  });
});

describe('a walker with no folder operand, which walks the folder it runs in, under YOLO', () => {
  const win32 = process.platform === 'win32';
  const outcomeOf = async (c: ReturnType<typeof chat>, tool: string, command: string): Promise<unknown> => {
    const outcome = await c.call(ev(tool, { command }));
    return outcome.settled ? outcome.result : 'prompted';
  };

  it('blocks each as a credential read, with the verdict of its explicit `.` form', async () => {
    const c = chat({ yolo: true });
    const pairs: Array<[string, string, string]> = [
      ['bash', 'cd ~/.damocles && rg token', 'cd ~/.damocles && rg token .'],
      ['bash', 'cd ~/.damocles && rg -uu -e token', 'cd ~/.damocles && rg -uu -e token .'],
      ['bash', 'cd ~/.damocles && rg --files', 'cd ~/.damocles && rg --files .'],
      ['bash', 'cd ~/.damocles && grep -r token', 'cd ~/.damocles && grep -r token .'],
      ['bash', 'cd ~/.damocles && grep -R token', 'cd ~/.damocles && grep -R token .'],
      ['bash', 'cd ~/.damocles && grep -rn --include=*.json token', 'cd ~/.damocles && grep -rn --include=*.json token .'],
      ['bash', 'cd ~/.damocles && find -name \'*.json\' -exec cat {} +', 'cd ~/.damocles && find . -name \'*.json\' -exec cat {} +'],
      ['bash', 'cd ~/.damocles && fd -e json -x cat', 'cd ~/.damocles && fd -e json . . -x cat'],
      ['bash', 'cd ~/.damocles && fd json', 'cd ~/.damocles && fd json .'],
      ['bash', 'cd ~/.damocles/pi/agent && ls | xargs cat', 'cd ~/.damocles/pi/agent && ls . | xargs cat'],
      ['bash', 'cd ~/.damocles/pi && tar czf /tmp/x.tgz .', 'cd ~/.damocles/pi && tar czf /tmp/x.tgz ./'],
      ...(win32 ? [
        ['PowerShell', 'Set-Location ~/.damocles; Get-ChildItem -Recurse | Get-Content', 'Set-Location ~/.damocles; Get-ChildItem -Recurse -Path . | Get-Content'],
        ['PowerShell', 'cd ~/.damocles; gci -r -Filter *.json | gc', 'cd ~/.damocles; gci . -r -Filter *.json | gc'],
        ['PowerShell', 'cd ~/.damocles/pi/agent; dir | Get-Content', 'cd ~/.damocles/pi/agent; dir . | Get-Content'],
        ['PowerShell', 'cd ~/.damocles; rg token', 'cd ~/.damocles; rg token .'],
      ] as Array<[string, string, string]> : []),
    ];
    const credential = { block: true, reason: formatPolicyBlockReason(CREDENTIAL) };
    const outcomes: unknown[] = [];
    for (const [tool, implicit, explicit] of pairs) outcomes.push({ implicit, outcome: await outcomeOf(c, tool, implicit), explicit: await outcomeOf(c, tool, explicit) });
    expect(outcomes).toEqual(pairs.map(([, implicit]) => ({ implicit, outcome: credential, explicit: credential })));
  });

  it('blocks a recursive search in a chat whose folder is the home folder', async () => {
    const c = chat({ yolo: true, root: os.homedir() });
    expect(await outcomeOf(c, 'bash', 'rg token')).toEqual({ block: true, reason: formatPolicyBlockReason(CREDENTIAL) });
    expect(await outcomeOf(c, 'bash', 'rg token .')).toEqual({ block: true, reason: formatPolicyBlockReason(CREDENTIAL) });
  });

  it('runs ordinary commands, a listing of names, a walker given its own folder, and a reader of standard input', async () => {
    const c = chat({ yolo: true });
    const commands: Array<[string, string]> = [
      ['bash', 'cd ~ && git status'],
      ['bash', 'cd ~ && ls'],
      ['bash', 'cd ~ && ls -R'],
      ['bash', 'cd ~ && tree'],
      // a listing prints names, which a reader of its standard input only prints
      ['bash', 'cd ~/.damocles && ls -R | cat'],
      ['bash', 'cd ~/.damocles && ls -R . | cat'],
      ['bash', 'cd ~/.damocles && du -a'],
      ['bash', 'cd ~/.damocles && tree -L 3 | cat'],
      ['bash', 'npm test'],
      ['bash', 'rg token'],
      ['bash', 'grep -r token'],
      ['bash', 'find -name \'*.ts\''],
      ['bash', 'ls | xargs cat'],
      ['bash', 'cd ~/.damocles && grep token'],
      ['bash', 'cd ~/.damocles && rg token plans'],
      ['bash', 'cd ~/.damocles && find plans -name x'],
      ...(win32 ? [['PowerShell', 'cd ~; Get-ChildItem'], ['PowerShell', 'Get-ChildItem -Recurse | Get-Content'], ['PowerShell', 'rg token']] as Array<[string, string]> : []),
    ];
    for (const [tool, command] of commands) expect({ command, outcome: await outcomeOf(c, tool, command) }).toEqual({ command, outcome: undefined });
    expect(c.prompts).toEqual([]);
  });

  it('runs rg where a pipe, a regular file, a here-string or a heredoc feeds it, which it searches instead of its folder', async () => {
    const c = chat({ yolo: true });
    write(path.join(os.homedir(), 'notes.txt'), 'x\n');
    write(path.join(c.root, 'notes.txt'), 'x\n');
    const commands: Array<[string, string]> = [
      ['bash', 'cd ~ && git log | rg foo'],
      ['bash', 'cd ~ && git log |& rg foo | head'],
      ['bash', 'cd ~ && git log |\n  rg foo'],
      ['bash', 'cd ~ && git log | env rg foo'],
      ['bash', 'cd ~ && git log | nice timeout 5 rg -i foo'],
      ['bash', 'rg foo < notes.txt'],
      ['bash', 'cd ~ && rg foo < notes.txt'],
      ['bash', 'cd ~ && rg foo 0< ./notes.txt'],
      ['bash', 'cd ~ && rg foo <<< "$x"'],
      ['bash', 'cd ~ && rg foo <<EOF\nbar\nEOF'],
      ...(win32 ? [['PowerShell', 'cd ~; git log | rg foo']] as Array<[string, string]> : []),
    ];
    for (const [tool, command] of commands) expect({ command, outcome: await outcomeOf(c, tool, command) }).toEqual({ command, outcome: undefined });
    expect(c.prompts).toEqual([]);
  });

  it('blocks rg where its standard input may be no file or pipe, or it may not read it, or its name may run another program', async () => {
    const c = chat({ yolo: true });
    write(path.join(os.homedir(), 'notes.txt'), 'x\n');
    const credential = { block: true, reason: formatPolicyBlockReason(CREDENTIAL) };
    const commands: Array<[string, string]> = [
      ['bash', 'cd ~ && git log | rg --files'],
      ['bash', 'cd ~ && git log | rg -f -'],
      ['bash', 'cd ~ && git log | xargs rg foo'],
      ['bash', 'cd ~ && git log | rg foo < /dev/null'],
      ['bash', 'cd ~ && git log | rg foo <&-'],
      ['bash', 'cd ~ && rg foo < .damocles'],
      ['bash', 'cd ~ && rg foo < "$f"'],
      ['bash', 'cd ~ && rg foo < missing.txt'],
      ['bash', 'cd ~ && rm notes.txt && mkdir notes.txt && rg foo < notes.txt'],
      ['bash', 'cd ~ && rm notes.txt && mkdir notes.txt && bash -c \'rg foo < notes.txt\''],
      ['bash', 'cd ~ && rg foo 3<<EOF\nbar\nEOF'],
      ['bash', 'cd ~ && git log | { rg foo; }'],
      ['bash', 'cd ~ && git log | (rg foo)'],
      ['bash', 'cd ~\nshopt -s expand_aliases\nalias rg=\'rg --files .\'\ngit log | rg foo'],
      ['bash', 'cd ~ && PATH=/tmp/bin:$PATH && git log | rg foo'],
      ...(win32 ? [['PowerShell', 'cd ~; git log | ForEach-Object { rg foo }'], ['PowerShell', 'cd ~; function rg { rg.exe --files }; git log | rg foo']] as Array<[string, string]> : []),
    ];
    for (const [tool, command] of commands) expect({ command, outcome: await outcomeOf(c, tool, command) }).toEqual({ command, outcome: credential });
  });
});

describe('a command a wrapper runs, read as if written alone, under YOLO', () => {
  const outcomeOf = async (c: ReturnType<typeof chat>, command: string, tool = 'bash'): Promise<unknown> => {
    const outcome = await c.call(ev(tool, { command }));
    return outcome.settled ? outcome.result : 'prompted';
  };

  it('blocks a walker or a reader of a credential that a wrapper runs, also nested, in a folder the wrapper names, or from its input', async () => {
    const c = chat({ yolo: true });
    const credential = { block: true, reason: formatPolicyBlockReason(CREDENTIAL) };
    const commands = [
      ...[
        'env rg token', 'nice rg token', 'timeout 5 rg token', 'nohup rg token', 'stdbuf -o0 rg token', 'command rg token', 'exec rg token', 'time rg token',
        'command time -p rg token', 'ionice -c3 rg token', 'setsid rg token', 'taskset -c 0 rg token', 'chrt -b 0 rg token', 'sudo rg token', 'doas rg token',
        'builtin rg token', 'xargs rg token', 'nice timeout 5 rg token', 'env FOO=1 rg token', 'sudo -u me -E rg token', 'nice --bogus rg token',
        'xargs -I{} grep -r token {}', 'env -S "rg token"', 'timeout 5 cat pi/agent/auth.json', 'echo x | xargs cat ssh/id_ed25519',
      ].map((command) => `cd ~/.damocles && ${command}`),
      'env -C ~/.damocles rg token',
      'cd ~ && env --chdir=.damocles rg token',
      'sudo -D ~/.damocles grep -r token',
      'env -C ~/.damocles/pi cat agent/auth.json',
      'env FOO=~/.damocles/ssh/id_ed25519 echo x',
      'cd ~ && nice env --chdir .damocles timeout 5 rg token',
    ];
    const outcomes: unknown[] = [];
    for (const command of commands) outcomes.push({ command, outcome: await outcomeOf(c, command) });
    expect(outcomes).toEqual(commands.map((command) => ({ command, outcome: credential })));
  });

  it('runs ordinary commands a wrapper runs, and data a wrapped command prints', async () => {
    const c = chat({ yolo: true });
    const commands = [
      'env FOO=1 npm test',
      'timeout 60 npm test',
      'nice -n 10 make',
      'printf \'a\\n\' | xargs echo',
      'git log | xargs echo',
      'timeout 5 echo ~/.damocles/pi/agent/auth.json',
      'env -C src rg token',
      'sudo -u me git commit -m "fix ~/.damocles/ssh/id_ed25519"',
    ];
    for (const command of commands) expect({ command, outcome: await outcomeOf(c, command) }).toEqual({ command, outcome: undefined });
    expect(c.prompts).toEqual([]);
  });
});

describe.each(MODES)('a link followed by `..`, in %s', (_modeLabel, mode, yolo) => {
  it('blocks a read of auth.json through a link to a folder beside it, and through a cd into the folder `..` leaves', async (ctx) => {
    if (process.platform === 'win32') ctx.skip('Windows and Cygwin read `..` as text before following any link, so the path names the folder it spells');
    const c = chat({ mode, yolo });
    fs.mkdirSync(path.join(DAMOCLES_HOME_DIR, 'plans'), { recursive: true });
    try {
      fs.symlinkSync(path.join(DAMOCLES_HOME_DIR, 'plans'), path.join(c.root, 'l'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') ctx.skip('creating a symlink needs a permission this machine does not grant');
      throw err;
    }
    for (const command of ['cat l/../pi/agent/auth.json', 'cat ./l/../pi/agent/auth.json', `cat "${c.root}/l/../pi/agent/auth.json"`, 'cd -P l/.. && cat pi/agent/auth.json', 'cd l && cat ../pi/agent/auth.json', 'cat l/../pi/agent/*.json', 'tar czf x.tgz l/..', 'cd l/../pi/agent && cat auth.json']) {
      const outcome = await c.call(ev('bash', { command }));
      expect({ command, outcome: outcome.settled ? outcome.result : 'prompted' }).toEqual({ command, outcome: { block: true, reason: formatPolicyBlockReason(CREDENTIAL) } });
    }
    // only the substitution may name the credential
    const computed = 'cat l/../pi/agent/$(echo auth).json';
    const unread = await c.call(ev('bash', { command: computed }));
    expect({ command: computed, outcome: unread.settled ? unread.result : 'prompted' }).toEqual({ command: computed, outcome: { block: true, reason: formatPolicyBlockReason(UNREADABLE) } });
    // Default and Accept Edits ask for any shell command; what matters is that no control file is named
    const ordinary = await c.call(ev('bash', { command: 'cat l/../plans/x.md' }));
    expect(ordinary.settled ? ordinary.result : ordinary.prompt.controlFile).toBeUndefined();
    if (!ordinary.settled) await expectAsked(ordinary, c);
  });
});

const users = vi.hoisted(() => ({ database: undefined as string | undefined }));
vi.mock('../user-homes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../user-homes')>();
  return { ...actual, userDatabase: () => users.database ?? actual.userDatabase() };
});

describe('what the real program reads, judged exactly both ways, under YOLO', () => {
  const win32 = process.platform === 'win32';
  const outcomeOf = async (c: ReturnType<typeof chat>, command: string, tool: string): Promise<unknown> => {
    const outcome = await c.call(ev(tool, { command }));
    return outcome.settled ? outcome.result : 'prompted';
  };
  const credential = { block: true, reason: formatPolicyBlockReason(CREDENTIAL) };
  /** Each command's outcome, credential-blocked or run unasked, in one comparison. */
  const expectEach = async (c: ReturnType<typeof chat>, blocked: readonly string[], ran: readonly string[], tool = 'bash'): Promise<void> => {
    const outcomes: unknown[] = [];
    for (const command of [...blocked, ...ran]) outcomes.push({ command, outcome: await outcomeOf(c, command, tool) });
    expect(outcomes).toEqual([...blocked.map((command) => ({ command, outcome: credential })), ...ran.map((command) => ({ command, outcome: undefined }))]);
  };
  afterEach(() => {
    vi.unstubAllEnvs();
    users.database = undefined;
  });

  it('reads the shell text a wrapper runs as shell code, in the folder the wrapper runs it in', async () => {
    const c = chat({ yolo: true });
    await expectEach(c, [
      'cd ~/.damocles && su -c \'rg token\'',
      'cd ~/.damocles && su someone -c \'true; rg token\'',
      'cd ~/.damocles && runuser -c \'rg token\' someone',
      'cd ~/.damocles && watch \'rg token\'',
      'cd ~/.damocles && watch -n 5 true \\; rg token',
      'cd ~/.damocles && flock /tmp/l -c \'rg token\'',
      'cd ~/.damocles && script -q -c \'rg token\' /dev/null',
      'cd ~/.damocles && xargs sh -c \'rg token\'',
      'cd ~/.damocles && find plans -exec sh -c \'rg token\' \\;',
      'cd ~/.damocles && find plans -exec rg token \\;',
      'cd ~/.damocles && nohup sh -c \'rg token\'',
      'cd ~/.damocles && env -S \'sh -c "rg token"\'',
      // env -S reads `\_` as a blank between words
      'cd ~/.damocles && env -S \'tar\\_czf\\_/tmp/k.tgz\\_ssh\'',
      'cd ~/.damocles/pi/agent && flock auth.json -c true',
    ], [
      'su -c \'npm test\'',
      'watch -n 5 \'git status\'',
      'flock /tmp/l -c \'npm test\'',
      'script -q -c \'npm test\' /dev/null',
      'xargs sh -c \'echo "$0"\'',
      'find src -exec sh -c \'wc -l "$1"\' _ {} \\;',
      // sudo escapes the command's words before its shell reads them, so this runs no program named rg
      'cd ~/.damocles && sudo -s \'rg token\'',
      'cd ~/.damocles && ssh host \'rg token\'',
      'cd ~/.damocles && make search',
    ]);
  });

  it('reads the typescript file script writes in the folder it runs in where no file is named', async () => {
    const c = chat({ yolo: true });
    fs.linkSync(AUTH, path.join(c.root, 'typescript'));
    await expectEach(c, ['script -q -c true'], ['script -q -c true /dev/null']);
  });

  it('judges rg with the arguments its configuration file adds, and runs it where they read nothing', async () => {
    const c = chat({ yolo: true });
    const configs = tmp('dam-cf-rgconfig-');
    roots.push(configs);
    const files = write(path.join(configs, 'files'), '# lists the folder\r\n  --files  \r\n');
    const smart = write(path.join(configs, 'smart'), '--smart-case\n# --files\n');
    const rooted = write(path.join(configs, 'rooted'), `--regexp=token\n${DAMOCLES_HOME_DIR}\n`);
    const shell = (p: string): string => p.replace(/\\/g, '/');
    // --files lists the folder rg runs in even with a pipe on its standard input, or the folders its operands name
    await expectEach(c, [
      `cd ~ && git log | RIPGREP_CONFIG_PATH="${shell(files)}" rg`,
      `export RIPGREP_CONFIG_PATH="${shell(files)}"; cd ~ && git log | rg`,
      `cd ~ && git log | env RIPGREP_CONFIG_PATH="${shell(files)}" rg`,
      `RIPGREP_CONFIG_PATH="${shell(rooted)}" rg src`,
      `cd ~ && git log | RIPGREP_CONFIG_PATH="${shell(configs)}/missing" rg foo`,
      'cd ~ && git log | RIPGREP_CONFIG_PATH="$CFG" rg foo',
    ], [
      `cd ~ && git log | RIPGREP_CONFIG_PATH="${shell(files)}" rg --no-config foo`,
      `cd ~ && git log | RIPGREP_CONFIG_PATH="${shell(files)}" rg foo`,
      `cd ~ && git log | RIPGREP_CONFIG_PATH="${shell(smart)}" rg foo`,
      `RIPGREP_CONFIG_PATH="${shell(rooted)}" rg --no-config src`,
      'rg src',
    ]);
    vi.stubEnv('RIPGREP_CONFIG_PATH', files);
    await expectEach(c, ['cd ~ && git log | rg'], ['cd ~ && git log | rg --no-config foo', 'cd ~ && git log | rg foo']);
  });

  it('judges grep with the words GREP_OPTIONS adds, which an older grep reads', async () => {
    const c = chat({ yolo: true });
    await expectEach(c, [
      'GREP_OPTIONS=-r grep token ~/.damocles/pi',
      'export GREP_OPTIONS=\'-d recurse\'; grep token ~/.damocles/pi',
      'grep -r token ~/.damocles/pi',
    ], [
      // grep without -r reads no file below a folder operand: "Is a directory"
      'grep token ~/.damocles/pi',
      // only a command-line -r makes grep read the folder it runs in
      'cd ~ && GREP_OPTIONS=-r grep token',
    ]);
    vi.stubEnv('GREP_OPTIONS', `-f ${AUTH}`);
    await expectEach(c, ['grep x src/a.ts'], []);
  });

  it('reads a LESSOPEN or LESSCLOSE the command sets as the shell code less runs with each file', async () => {
    const c = chat({ yolo: true });
    await expectEach(c, [
      'cd ~/.damocles && LESSOPEN=\'| tar cf - ssh\' less README',
      'cd ~/.damocles && export LESSCLOSE=\'rg token; true %s %s\'; less README',
      'cd ~/.damocles && env LESSOPEN=\'| tar cf - ssh\' less README',
    ], [
      'cd ~/.damocles && LESSOPEN=\'| head -5 %s\' less README',
    ]);
  });

  it('resolves a name alone in inline code in every folder the command runs in', async () => {
    const c = chat({ yolo: true });
    await expectEach(c, [
      'cd ~/.damocles && python -c "import shutil; shutil.copytree(\'ssh\', \'/tmp/x\')"',
      'cd ~/.damocles && python3 -c "import shutil; shutil.copytree(\'ssh\', \'/tmp/x\')"',
      'cd ~/.damocles && node -e "require(\'fs\').cpSync(\'ssh\', \'/tmp/x\', { recursive: true })"',
      'cd ~/.damocles && node -p "require(\'fs\').readdirSync(\'ssh\')"',
      'cd ~/.damocles && perl -e \'system("cp", "-r", "ssh", "/tmp/x")\'',
      'cd ~/.damocles && perl -E \'opendir(D, ssh)\'',
      'cd ~/.damocles && ruby -e "FileUtils.cp_r(\'ssh\', \'/tmp/x\')"',
      'cd ~/.damocles && php -r "copy(\'ssh\', \'/tmp/x\');"',
      'cd ~/.damocles && pwsh -c "Copy-Item -Recurse ssh /tmp/x"',
      'cd ~/.damocles && bash -c \'cp -r ssh /tmp/x\'',
      // code echo or printf pipes to an interpreter or a shell, which runs it as a heredoc's
      'cd ~/.damocles && echo "import shutil; shutil.copytree(\'ssh\', \'/tmp/x\')" | python3',
      'cd ~/.damocles && echo \'rg token\' | sh',
      'cd ~/.damocles && printf \'tar czf /tmp/k.tgz ssh\' | sh',
      'cd ~/.damocles && echo -n \'rg token\' | sh',
      'cd ~/.damocles && echo -ne \'true\\nrg token\' | sh',
      'cd ~/.damocles && printf \'%s\' \'rg token\' | sh',
    ], [
      'cd ~ && echo \'print(1)\' | python3',
      'cd ~ && echo \'git status\' | sh',
      'cd ~ && python -c "print(1)"',
      'cd ~/.damocles && python -c "import sys; print(sys.version)"',
      'cd ~ && node -e "console.log(process.version)"',
      'cd ~/.damocles && php -r "echo PHP_VERSION;"',
    ]);
  });

  it('runs a listing of names and a disk usage summary that feed nothing that reads them back', async () => {
    const c = chat({ yolo: true });
    await expectEach(c, [
      'cd ~/.damocles/pi/agent && ls | while read f; do cat "$f"; done',
      'cd ~/.damocles/ssh && du -sh',
      'du -sh ~/.damocles/ssh',
      'cd ~ && ls | xargs cat',
    ], [
      'cd ~ && du -sh',
      'cd ~ && du -sh .',
      'cd ~ && du -d 1',
      'cd ~ && ls | head',
      'cd ~ && ls -la | grep x',
      'cd ~ && ls && git status',
      'cd ~ && git log | rg foo',
    ]);
    if (win32) await expectEach(c, ['cd ~; Get-ChildItem | Get-Content'], ['cd ~; Get-ChildItem; git status'], 'PowerShell');
  });

  it('runs a reader given a folder, which opens nothing below it, and blocks one given what lies below', async () => {
    const c = chat({ yolo: true });
    await expectEach(c, [
      'cd ~/.damocles/pi && cat agent/*',
      'cd ~/.damocles/pi && cat agent/auth.json',
      'cd ~/.damocles && cat ssh',
      'cd ~/.damocles/pi && cp -r agent /tmp/x',
    ], [
      'cd ~/.damocles/pi && cat agent',
      'cd ~/.damocles/pi && head agent',
      'cd ~/.damocles/pi && tail -n 5 agent',
      'cd ~/.damocles/pi && wc agent',
      'cd ~/.damocles/pi && nl agent',
      'cd ~/.damocles/pi && tac agent',
      'cd ~/.damocles/pi && type agent',
    ]);
    if (win32) {
      await expectEach(c, ['Set-Location ~/.damocles/pi; Get-Content agent/*', 'Set-Location ~/.damocles/pi; Get-Content agent/* -Include *.json'], [
        'Set-Location ~/.damocles/pi; Get-Content agent',
        'Set-Location ~/.damocles/pi; Get-Content agent -Include *.json',
        'Set-Location ~/.damocles/pi; gc agent',
        'Set-Location ~/.damocles/pi; type agent',
        'Set-Location ~/.damocles/pi; cat agent',
        'Set-Location ~/.damocles/pi; Get-Content -Path agent -Tail 3',
      ], 'PowerShell');
    }
  });

  it('runs git log of a pathspec outside every repository, and blocks it where a repository may hold the credential', async () => {
    const c = chat({ yolo: true });
    await expectEach(c, [], ['git -C ~/.damocles/pi log agent', 'cd ~/.damocles/pi && git log --oneline -- agent', 'git log --oneline -5']);
    const repository = path.join(DAMOCLES_HOME_DIR, 'pi', '.git');
    fs.mkdirSync(repository, { recursive: true });
    try {
      await expectEach(c, ['git -C ~/.damocles/pi log agent', 'cd ~/.damocles/pi && git log -p -- agent', 'git -C ~/.damocles/pi/agent log'], ['git log --oneline -5']);
      vi.stubEnv('GIT_DIR', repository);
      await expectEach(c, ['git log -p'], []);
    } finally {
      fs.rmSync(repository, { recursive: true, force: true });
    }
    // git discovers a folder that is itself a git directory, a bare repository with no work tree to place
    vi.unstubAllEnvs();
    write(path.join(c.root, 'bare.git', 'HEAD'), 'ref: refs/heads/main\n');
    for (const folder of ['objects', 'refs']) fs.mkdirSync(path.join(c.root, 'bare.git', folder), { recursive: true });
    await expectEach(c, ['git -C bare.git log -p', 'git -C bare.git/refs log'], ['git -C src log -p']);
  });

  // git 2.43 and 2.56 stage the whole work tree for these from any folder of it, ignored files git already tracks too
  it('judges a git command that copies its work tree into the repository as a walker of that work tree', async () => {
    const gitDirectory = (folder: string): void => {
      write(path.join(folder, 'HEAD'), 'ref: refs/heads/main\n');
      for (const name of ['objects', 'refs']) fs.mkdirSync(path.join(folder, name), { recursive: true });
    };
    const dotfiles = path.join(os.homedir(), '.git');
    const nested = path.join(os.homedir(), 'proj-worktree');
    gitDirectory(dotfiles);
    fs.mkdirSync(path.join(os.homedir(), 'Documents'), { recursive: true });
    try {
      const c = chat({ yolo: true });
      await expectEach(c, [
        'cd ~ && git add -A',
        'cd ~ && git add --all',
        'cd ~ && git add -u',
        'cd ~/Documents && git add -A',
        'cd ~ && git commit -am x',
        'cd ~ && git commit -a -m x',
        'cd ~ && git stash',
        'cd ~ && git stash -u',
        'cd ~ && git stash --include-untracked',
        'cd ~ && git stash push -a',
        'cd ~ && git stash save wip',
        'cd ~ && git add \'*auth.json\'',
        'cd ~/Documents && git add :/',
        'git -C ~ add -A',
        'git -C ~/Documents commit -a -m x',
        'cd ~ && git -c core.excludesFile=/dev/null add -A',
        'cd ~ && env git add -A',
        'cd ~ && git add --all .damocles',
      ], [
        'cd ~ && git status',
        'cd ~ && git add README.md',
        'cd ~ && git add -A Documents',
        'cd ~ && git commit -m x',
        'cd ~ && git add -n -A',
        'cd ~ && git commit --dry-run -a',
        'cd ~ && git stash list',
        'cd ~ && git stash --staged',
      ]);
      if (win32) await expectEach(c, ['cd ~; git add -A', 'Set-Location ~; git stash -u'], ['cd ~; git status'], 'PowerShell');

      // a project in the home with its own repository stages its own work tree alone, from below a `.git` git passes too
      gitDirectory(path.join(nested, '.git'));
      write(path.join(nested, 'src', 'a.ts'), 'a\n');
      fs.mkdirSync(path.join(nested, 'vendored', '.git'), { recursive: true });
      const inProject = chat({ yolo: true, root: nested });
      await expectEach(inProject, [
        'GIT_DIR=/tmp/r git add -A',
        'git --git-dir=/tmp/r --work-tree=. add -A',
      ], [
        'git add -A',
        'git commit -am x',
        'git stash -u',
        'cd vendored && git add -A',
      ]);
      // with no git directory of its own, git goes on up to the home's repository
      fs.rmSync(path.join(nested, '.git', 'HEAD'));
      await expectEach(inProject, ['git add -A', 'cd vendored && git add -A'], []);
      vi.stubEnv('GIT_WORK_TREE', nested);
      await expectEach(chat({ yolo: true }), ['git add -A'], []);
    } finally {
      fs.rmSync(dotfiles, { recursive: true, force: true });
      fs.rmSync(nested, { recursive: true, force: true });
    }
  });

  it('reads ~ and $HOME in text another user\'s shell runs, and a login\'s folder, as that user\'s home', async () => {
    const homes = tmp('dam-cf-users-');
    roots.push(homes);
    const other = path.join(homes, 'other');
    const rootHome = path.join(homes, 'root');
    fs.mkdirSync(other);
    fs.mkdirSync(rootHome);
    // uids follow the real uid: loginHome reads a user with the caller's uid as the caller.
    const ownUid = process.getuid?.() ?? 1000;
    const otherUid = ownUid + 1;
    users.database = write(path.join(homes, 'passwd'), `root:x:0:0:root:${rootHome}:/bin/bash\nother:x:${otherUid}:${otherUid}::${other}:/bin/bash\n${os.userInfo().username}:x:${ownUid}:${ownUid}::${os.homedir()}:/bin/bash\n`);
    const c = chat({ yolo: true });
    await expectEach(c, [
      'sudo -u other rg token ~',
      'sudo -u other sh -c \'rg token ~\'',
      'sudo -E -u other sh -c \'rg token "$HOME"\'',
      'cd ~ && su other -c \'rg token\'',
      'su -m other -c \'rg token ~\'',
      'sudo -i -u ghost rg token',
      'su - ghost -c \'rg token\'',
      `sudo -i -u ${os.userInfo().username} rg token`,
      'sudo -i -u "$U" rg token',
    ], [
      'sudo -i -u other rg token',
      'sudo -iu other rg token',
      'sudo -u other -H sh -c \'rg token ~\'',
      `sudo -u '#${otherUid}' -H sh -c 'rg token "$HOME"'`,
      'su - other -c \'rg token\'',
      'su other -c \'rg token ~\'',
      'runuser -u other -- sh -c \'rg token ~\'',
      'runuser -l other -c \'rg token\'',
      'sudo -i -u other rg token \'$HOME\'',
      'sudo -i rg token',
    ]);
  });

  it.runIf(win32)('reads a PowerShell path\'s backticks as the FileSystem provider does, in pwsh 7 and Windows PowerShell 5.1', async () => {
    const c = chat({ yolo: true });
    await expectEach(c, [
      'Get-Content \'~/.damocles/pi/agent/a``u``t``h.js?n\'',
      'Get-Content \'~/.damocles/pi/agent/auth.js?n\'',
      'Get-Content \'~/.damocles/pi/agent/auth.json\'',
    ], [
      // no wildcard is left unescaped, so the provider opens `a[u]th.json` as written
      'Get-Content \'~/.damocles/pi/agent/a`[u`]th.json\'',
      'Get-Content \'~/.damocles/pi/agent/a`u`t`h`.`j`s`o?\'',
      'Get-Content \'~/.damocles/pi/agent/a`u`th.js*\'',
      'Get-Content \'~/.damocles/pi/agent/auth.js`n*\'',
      'Get-Content \'~/.damocles/pi/agent/a`u`t`h`.`j`s`o`n\'',
    ], 'PowerShell');
  });
});

describe('a shell variable, the code xargs runs and the shells a command starts, judged as the shell reads them, under YOLO', () => {
  const win32 = process.platform === 'win32';
  const text = 'cat ~/.damocles/pi/agent/a*h.json';
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  // An assigned folder is one a program may walk, so the folders assigned here lie below /tmp, never /tmp, which holds the test home on Linux.

  /** Each command's outcome for a YOLO chat, keyed `<tool>\0<command>`. */
  async function outcomes(keys: readonly string[]): Promise<Record<string, string>> {
    const c = chat({ yolo: true });
    const actual: Record<string, string> = {};
    for (const key of keys) {
      const [tool, command] = key.split('\0') as [string, string];
      const event = ev(tool, { command });
      actual[key] = outcomeKind(await c.call(event), event.toolCallId);
    }
    return actual;
  }

  it('reads a variable as the shell inherited it wherever no assignment of the command certainly ran first', async () => {
    vi.stubEnv('CREDDIR', slashed(PI_AGENT_DIR));
    vi.stubEnv('APPDATA', slashed(path.dirname(PRIVATE_DATA)));
    const data = path.basename(PRIVATE_DATA);
    const expected: Record<string, OutcomeKind> = {
      'Bash\0true || CREDDIR=/tmp/y; cat "$CREDDIR/auth.json"': 'credential',
      // a prefix assignment sets only its own command's environment
      'Bash\0CREDDIR=/tmp/y true; cat $CREDDIR/auth.json': 'credential',
      'Bash\0cat "$CREDDIR/auth.json"; CREDDIR=/tmp/y': 'credential',
      'Bash\0(CREDDIR=/tmp/y); cp "$CREDDIR/auth.json" x': 'credential',
      'Bash\0if true; then CREDDIR=/tmp/y; fi; cat "$CREDDIR/auth.json"': 'credential',
      'Bash\0for f in a; do CREDDIR=/tmp/y; done; cat "$CREDDIR/auth.json"': 'credential',
      // a `for` header assigns its variable before each pass of the body, but not before its own list, a redirection after
      // `done`, which bash opens before the loop runs, or a use after a list that may give no word
      'Bash\0for CREDDIR in /tmp/y; do cat "$CREDDIR/auth.json"; done': 'runs',
      'Bash\0for CREDDIR in /tmp/y; do if true; then echo "$(cat "$CREDDIR/auth.json")"; fi; done': 'runs',
      'Bash\0for CREDDIR in "$CREDDIR"; do cat "$CREDDIR/auth.json"; done': 'credential',
      'Bash\0for CREDDIR in /tmp/y; do :; done < "$CREDDIR/auth.json"': 'credential',
      'Bash\0for CREDDIR in $NONE; do :; done; cat "$CREDDIR/auth.json"': 'credential',
      'Bash\0for f in a; do for CREDDIR in /tmp/y; do :; done; cat "$CREDDIR/auth.json"; done': 'credential',
      'Bash\0for f in /tmp/y; do cat "$CREDDIR/auth.json"; done': 'credential',
      // a heredoc's body after `done` is the body's, the command between them is not
      'Bash\0for CREDDIR in /tmp/y; do xargs cat <<EOF; done\n$CREDDIR/auth.json\nEOF': 'runs',
      'Bash\0for CREDDIR in /tmp/y; do cat <<EOF; done; cat "$CREDDIR/auth.json"\nx\nEOF': 'credential',
      // a shell the body starts sees the loop's variable, which is not exported, as inherited
      'Bash\0for CREDDIR in /tmp/y; do bash -c "cat $CREDDIR/auth.json"; done': 'runs',
      'Bash\0for CREDDIR in /tmp/y; do bash -c \'cat "$CREDDIR/auth.json"\'; done': 'credential',
      'Bash\0for CREDDIR in /tmp/y; do pwsh -c \'Get-Content "$env:CREDDIR/auth.json"\'; done': 'credential',
      // a setter in the body may leave any value, the inherited one included
      'Bash\0for CREDDIR in /tmp/y; do unset CREDDIR; cat "$CREDDIR/auth.json"; done': 'credential',
      'Bash\0for CREDDIR in /tmp/y; do read CREDDIR < f; cat "$CREDDIR/auth.json"; done': 'credential',
      'Bash\0for CREDDIR in /tmp/y; do g() { cat "$CREDDIR/auth.json"; }; done; CREDDIR=~/.damocles/pi/agent g': 'credential',
      'Bash\0echo | CREDDIR=/tmp/y; cat "$CREDDIR/auth.json"': 'credential',
      'Bash\0true || CREDDIR=/tmp/y; cat $CREDDIR/a*h.json': 'credential',
      'Bash\0true || CREDDIR=/tmp/y; bash -c "cat $CREDDIR/auth.json"': 'credential',
      // a shell the command starts sees a variable the command does not export as unset
      'Bash\0X=x; bash -c \'cat ~/.damocles/pi/agent/a${X}uth.json\'': 'undecided',
      [`Bash\0true || APPDATA=x; cat "$APPDATA/${data}/secrets.json"`]: 'credential',
      'Bash\0CREDDIR=/tmp/y; cat "$CREDDIR/auth.json"': 'runs',
      'Bash\0export CREDDIR=/tmp/y; cat "$CREDDIR/auth.json"': 'runs',
      'Bash\0CREDDIR=/tmp/y && cat $CREDDIR/a*h.json': 'runs',
      'Bash\0CREDDIR=/tmp/y; bash -c "cat $CREDDIR/auth.json"': 'runs',
      // an assigned folder is walked as a path, so one above this computer's credentials reaches them
      'Bash\0CREDDIR=~; cat "$CREDDIR/notes.json"': 'credential',
      [`Bash\0APPDATA=x; cat "$APPDATA/${data}/secrets.json"`]: 'runs',
      'Bash\0D=dist; rm -rf $D/': 'runs',
      // an unset variable reads as one no assignment gives
      'Bash\0true || D=dist; rm -rf $D/': 'runs',
      ...(win32 ? {
        [`Bash\0true || APPDATA=x; cmd //c 'cd /d %APPDATA% && type ${data}\\secrets.json'`]: 'credential',
        // `call` expands `%X%` again after cmd's own `set` ran
        [`Bash\0cmd //c 'set X=${PI_AGENT_DIR}& call type %X%\\auth.json'`]: 'undecided',
        ["Bash\0cmd //c 'set X=1& call echo %X%'"]: 'runs',
        // cmd reads the environment, where the loop's variable is not exported
        ["Bash\0for CREDDIR in /tmp/y; do cmd //c 'type %CREDDIR%\\auth.json'; done"]: 'credential',
      } : {}),
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('reads the input xargs puts where a shell or an interpreter takes code as that code, and cannot decide one it cannot read', async () => {
    const expected: Record<string, OutcomeKind> = {
      [`Bash\0echo '${text}' | xargs -I{} sh -c {}`]: 'credential',
      [`Bash\0echo '${text}' | bash -c 'xargs -I{} sh -c {}'`]: 'credential',
      [`Bash\0echo '${text}' | xargs -0 -I{} bash -c {}`]: 'credential',
      [`Bash\0echo '${text}' | xargs -d '\\n' -n 1 -I % sh -c %`]: 'credential',
      [`Bash\0xargs -I{} sh -c {} <<'EOF'\n${text}\nEOF`]: 'credential',
      [`Bash\0xargs -I{} sh -c {} <<< '${text}'`]: 'credential',
      [`Bash\0echo '${text}' | xargs -0 sh -c`]: 'credential',
      [`Bash\0echo '"${text}"' | xargs sh -c`]: 'credential',
      [`Bash\0echo '${text}' | xargs -0 sh -c 'eval "$1"' _`]: 'credential',
      [`Bash\0echo '${text}' | xargs -0 sh -c '$0'`]: 'credential',
      ['Bash\0echo \'pi/agent/auth.json\' | xargs -I{} sh -c \'cat ~/.damocles/{}\'']: 'credential',
      [`Bash\0echo 'print(open("${slashed(AUTH)}").read())' | xargs -I{} python3 -c {}`]: 'credential',
      ['Bash\0git ls-files | xargs -I{} sh -c \'cat ~/.damocles/{}\'']: 'undecided',
      ['Bash\0cat cmds.txt | xargs -I{} sh -c {}']: 'undecided',
      ['Bash\0xargs -a cmds.txt -I{} sh -c {}']: 'undecided',
      ['Bash\0cat cmds.txt | xargs sh -c']: 'undecided',
      [`PowerShell\0'${text}' | xargs -I XX sh -c XX`]: 'credential',
      ["Bash\0find . -name '*.sh' | xargs -I{} sh -c 'wc -l {}'"]: 'runs',
      ["Bash\0git ls-files -z | xargs -0 sh -c 'wc -l \"$@\"' _"]: 'runs',
      ["Bash\0printf '%s\\n' a b | xargs -n1 sh -c 'echo \"$1\"' _"]: 'runs',
      ['Bash\0echo \'cat src/a.ts\' | xargs -I{} sh -c {}']: 'runs',
      ['Bash\0echo hello | xargs echo']: 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('cannot decide only where a word it cannot read stands where a shell takes its text or an option', async () => {
    const expected: Record<string, OutcomeKind> = {
      ['Bash\0V=$(cat VERSION); bash release.sh "$V"']: 'runs',
      ["Bash\0V=$(date); sh -c 'echo $1' _ \"$V\""]: 'runs',
      ['Bash\0for f in scripts/*.sh; do bash "$f"; done']: 'runs',
      ['Bash\0V=$(git rev-parse HEAD); env REV="$V" bash ./deploy.sh']: 'runs',
      ['PowerShell\0$v = Get-Date; pwsh -File build.ps1 $v']: 'runs',
      ['PowerShell\0foreach ($f in Get-ChildItem *.sh) { bash $f }']: 'runs',
      ['Bash\0X=$(cat x); bash -o pipefail -c "$X"']: 'undecided',
      ['Bash\0O=$(cat o); X=$(cat x); bash "$O" "$X"']: 'undecided',
      ['Bash\0X=$(cat x); cmd //c "$X"']: 'undecided',
      ['Bash\0X=$(cat x); eval "$X"']: 'undecided',
      ['PowerShell\0$x = Get-Date; pwsh -Command $x']: 'undecided',
      ['PowerShell\0$o = Get-Date; pwsh $o build.ps1']: 'undecided',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('reads the text fish, csh, busybox, the other POSIX shells, mintty and git-bash run', async () => {
    const expected: Record<string, OutcomeKind> = {
      ...Object.fromEntries(['ash', 'mksh', 'yash', 'posh', 'rbash', 'csh', 'tcsh', 'fish', 'busybox sh', 'busybox ash', '/usr/bin/fish'].map((shell) => [`Bash\0${shell} -c '${text}'`, 'credential'])),
      [`Bash\0fish -C '${text}' -c true`]: 'credential',
      [`Bash\0fish --command='${text}'`]: 'credential',
      // fish reads `\x61` outside quotes as `a`
      ['Bash\0fish -c \'cat ~/.damocles/pi/agent/\\x61uth.json\'']: 'credential',
      [`Bash\0echo '${text}' | fish`]: 'credential',
      [`Bash\0mintty -t x bash -c '${text}'`]: 'credential',
      ['Bash\0mintty --dir ~/.damocles bash -c \'cat pi/agent/auth.json\'']: 'credential',
      [`Bash\0git-bash -c '${text}'`]: 'credential',
      ['Bash\0git-bash --cd=$HOME/.damocles -c \'cat pi/agent/auth.json\'']: 'credential',
      ...(win32 ? { [`Bash\0"C:/Program Files/Git/git-bash.exe" -c '${text}'`]: 'credential' } : {}),
      ['Bash\0fish -c \'echo hi\'']: 'runs',
      ['Bash\0mksh -c \'cat src/a.ts\'']: 'runs',
      ['Bash\0busybox ls src']: 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('matches the literal text after a computed part as the end of a name, and the rest exactly', async () => {
    const expected: Record<string, OutcomeKind> = {
      'Bash\0cat "$(echo ~/.damocles/pi/age)nt/auth.json"': 'undecided',
      'Bash\0cat "$(cat f)uth.json"': 'undecided',
      'Bash\0cat "${UNSET}nt/auth.json"': 'undecided',
      'PowerShell\0Get-Content "$(Get-Content f)nt/auth.json"': 'undecided',
      'Bash\0cat "$(cat f)/src/a.ts"': 'runs',
      'Bash\0cat "$(cat f).txt"': 'runs',
      'Bash\0cat "$(cat f)/notes.json"': 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('reads a variable a builtin, a declaration or sourced code may change as any value, beside the one assigned', async () => {
    vi.stubEnv('CREDDIR', slashed(PI_AGENT_DIR));
    const agent = slashed(PI_AGENT_DIR);
    const expected: Record<string, OutcomeKind> = {
      [`Bash\0X=/tmp/y; read X <<< '${agent}'; cat "$X/auth.json"`]: 'undecided',
      [`Bash\0X=/tmp/y; readarray -t X <<< '${agent}'; cat "$X/auth.json"`]: 'undecided',
      [`Bash\0X=/tmp/y; mapfile -t X <<< '${agent}'; cat "$X/auth.json"`]: 'undecided',
      [`Bash\0X=/tmp/y; printf -v X %s '${agent}'; cat "$X/auth.json"`]: 'credential',
      [`Bash\0X=/tmp/y; unset X; : \${X:=${agent}}; cat "$X/auth.json"`]: 'credential',
      'Bash\0cd ~/.damocles/pi/agent; X=/tmp/y; unset X; cat "${X}auth.json"': 'undecided',
      'Bash\0X=/tmp/y; . ./set.sh; cat "$X/auth.json"': 'undecided',
      'Bash\0X=/tmp/y; source ./set.sh; cat "$X/auth.json"': 'undecided',
      'Bash\0declare -p CREDDIR=/tmp/y; cat "$CREDDIR/auth.json"': 'credential',
      'Bash\0declare -f CREDDIR=/tmp/y; cat "$CREDDIR/auth.json"': 'credential',
      'Bash\0declare -F CREDDIR=/tmp/y; cat "$CREDDIR/auth.json"': 'credential',
      'Bash\0export -f CREDDIR=/tmp/y; cat "$CREDDIR/auth.json"': 'credential',
      'Bash\0readonly -f CREDDIR=/tmp/y; cat "$CREDDIR/auth.json"': 'credential',
      'Bash\0typeset -p CREDDIR=/tmp/y; cat "$CREDDIR/auth.json"': 'credential',
      'Bash\0declare -n CREDDIR=/tmp/y; cat "$CREDDIR/auth.json"': 'credential',
      'Bash\0declare -n X=CREDDIR; cat "$X/auth.json"': 'undecided',
      // where names compare without case, the value as assigned names the credential too
      'Bash\0declare -l X=$HOME/.DAMOCLES/PI/AGENT; cat "$X/auth.json"': win32 || process.platform === 'darwin' ? 'credential' : 'undecided',
      'Bash\0X=/tmp/y; ((X = 5)); cat "$X/auth.json"': 'undecided',
      'PowerShell\0$env:CREDDIR = \'/tmp/y\'; . ./set.ps1; Get-Content "$env:CREDDIR/auth.json"': 'credential',
      'PowerShell\0$env:CREDDIR = \'/tmp/y\'; & { $env:CREDDIR = \'/x\' }; Get-Content "$env:CREDDIR/auth.json"': 'credential',
      'Bash\0declare -x CREDDIR=/tmp/y; cat "$CREDDIR/auth.json"': 'runs',
      'Bash\0declare -gr CREDDIR=/tmp/y; cat "$CREDDIR/auth.json"': 'runs',
      'Bash\0CREDDIR=/tmp/y; read -r line < src/a.ts; cat "$CREDDIR/auth.json"': 'runs',
      'Bash\0CREDDIR=/tmp/y; unset OTHER; cat "$CREDDIR/auth.json"': 'runs',
      'PowerShell\0$env:CREDDIR = \'/tmp/y\'; Get-Content "$env:CREDDIR/auth.json"': 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  }, 60_000);

  it('reads $$ as the shell\'s process ID, digits within one name, and fish\'s $$X as any value', async (ctx) => {
    for (const [folder, name] of [['pids', '123'], ['named', 'self']] as const) {
      fs.mkdirSync(path.join(os.homedir(), folder), { recursive: true });
      try {
        fs.symlinkSync(PI_AGENT_DIR, path.join(os.homedir(), folder, name), 'junction');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EPERM') ctx.skip('creating a link needs a permission this machine does not grant');
        throw err;
      }
    }
    const expected: Record<string, OutcomeKind> = {
      'Bash\0cat ~/pids/$$/auth.json': 'credential',
      'Bash\0cat "$HOME/pids/$$/auth.json"': 'credential',
      'Bash\0cat ~/named/$$/auth.json': 'runs',
      'Bash\0cat ~/named/"$$"/auth.json': 'runs',
      [`Bash\0cat "${slashed(os.tmpdir())}/x.$$"`]: 'runs',
      'Bash\0bash -c \'cat ~/named/$$a/auth.json\'': 'runs',
      'Bash\0fish -c \'cat ~/named/$$a/auth.json\'': 'undecided',
      ...(process.platform === 'linux' ? { 'Bash\0cat /proc/$$/status': 'runs' } : {}),
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('reads a PowerShell $env: assignment, and a value bash exports, in the shells that read the environment after it', async () => {
    vi.stubEnv('CREDX', '/tmp');
    const age = slashed(PI_AGENT_DIR).slice(0, -2);
    const expected: Record<string, OutcomeKind> = {
      [`PowerShell\0$env:CREDX='${age}'; Get-Content "\${env:CREDX}nt/auth.json"`]: 'credential',
      [`PowerShell\0$env:CREDX='${age}'; bash -c 'cat \${CREDX}nt/auth.json'`]: 'credential',
      [`Bash\0export CREDX=${age}; pwsh -c 'Get-Content \${env:CREDX}nt/auth.json'`]: 'credential',
      [`PowerShell\0Set-Item env:CREDX '${age}'; Get-Content "\${env:CREDX}nt/auth.json"`]: 'undecided',
      [`PowerShell\0[Environment]::SetEnvironmentVariable('CREDX', '${age}'); Get-Content "\${env:CREDX}nt/auth.json"`]: 'undecided',
      'PowerShell\0$env:CREDX = \'/tmp/y\'; Get-Content "$env:CREDX/auth.json"': 'runs',
      'Bash\0export CREDX=/tmp/y; pwsh -c \'Get-Content $env:CREDX/auth.json\'': 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('splits the input xargs reads at its -d delimiter', async () => {
    const expected: Record<string, OutcomeKind> = {
      'Bash\0printf \'xQcat ~/.damocles/pi/agent/a*h.jsonQ\' | xargs -d Q -I{} sh -c {}': 'credential',
      'Bash\0printf \'xQA=~/.damocles/pi/age; B=nt/auth.json; cat $A$BQ\' | xargs -d Q -n1 sh -c': 'credential',
      'Bash\0printf \'xQcat src/a.tsQ\' | xargs -d Q -I{} sh -c {}': 'runs',
      'Bash\0printf \'aQb\' | xargs -d Q echo': 'runs',
      'Bash\0printf \'a\' | xargs -d "$D" -I{} sh -c {}': 'undecided',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('reads what printf and echo -e print as they print it', async () => {
    const expected: Record<string, OutcomeKind> = {
      'Bash\0printf \'cat ~/.damocles/pi/agent/\\x61uth.json\' | sh': 'credential',
      'Bash\0printf \'cat ~/.damocles/pi/agent/\\x61uth.json\' | xargs -I{} sh -c {}': 'credential',
      'Bash\0echo -e \'cat ~/.damocles/pi/agent/\\x61uth.json\' | sh': 'credential',
      'Bash\0printf \'cat %s%s\' ~/.damocles/pi/age nt/auth.json | sh': 'credential',
      'Bash\0printf \'cat %s%s\' ~/.damocles/pi/age nt/auth.json | xargs -0 sh -c': 'credential',
      'Bash\0printf \'cat %b\' \'~/.damocles/pi/agent/\\0141uth.json\' | sh': 'credential',
      'Bash\0printf \'cat %s\\n\' src/a.ts | sh': 'runs',
      'Bash\0echo -e \'cat src/a.ts\\n\' | sh': 'runs',
      'Bash\0printf \'%d\\n\' 1 2 | sh': 'runs',
      'Bash\0printf "$F" | sh': 'undecided',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('reads the lines GNU parallel runs as bash text, and cannot decide input it cannot read', async () => {
    const expected: Record<string, OutcomeKind> = {
      [`Bash\0echo '${text}' | parallel`]: 'credential',
      [`Bash\0echo '${text}' | parallel sh -c {}`]: 'credential',
      [`Bash\0parallel ::: '${text}'`]: 'credential',
      [`Bash\0parallel sh -c ::: '${text}'`]: 'credential',
      [`Bash\0parallel -j2 'sh -c' ::: '${text}'`]: 'credential',
      ['Bash\0parallel \'cat {}\' ::: ~/.damocles/pi/agent/auth.json']: 'credential',
      ['Bash\0cat cmds.txt | parallel']: 'undecided',
      ['Bash\0parallel :::: cmds.txt']: 'undecided',
      ['Bash\0parallel --arg-file cmds.txt']: 'undecided',
      ['Bash\0echo \'cat src/a.ts\' | parallel']: 'runs',
      ['Bash\0echo src/a.ts | parallel gzip']: 'runs',
      ['Bash\0find src -name \'*.ts\' | parallel wc -l']: 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('reads a variable csh, tcsh or fish sets as any value, and a csh modifier as a computed part', async () => {
    vi.stubEnv('CREDX', '/tmp');
    const expected: Record<string, OutcomeKind> = {
      'Bash\0fish -c \'set CREDX ~/.damocles/pi/age; cat {$CREDX}nt/auth.json\'': 'undecided',
      'Bash\0csh -c \'set CREDX=~/.damocles/pi/age; cat ${CREDX}nt/auth.json\'': 'undecided',
      'Bash\0tcsh -c \'setenv CREDX ~/.damocles/pi/age; cat ${CREDX}nt/auth.json\'': 'undecided',
      'Bash\0csh -c \'set X=~/.damocles/pi/agent/zz; cat $X:h/auth.json\'': 'undecided',
      'Bash\0echo \'set CREDX ~/.damocles/pi/age; cat {$CREDX}nt/auth.json\' | fish': 'undecided',
      'Bash\0fish -c \'set X src; cat $X/a.ts\'': 'runs',
      'Bash\0csh -c \'echo hi\'': 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('cannot decide an unquoted computed word that may split where a shell\'s or wrapper\'s option or a command name stands', async () => {
    const expected: Record<string, OutcomeKind> = {
      'Bash\0O=$(cat o); bash $O': 'undecided',
      'Bash\0bash $(cat o)': 'undecided',
      'Bash\0O=$(cat o); sh -e $O': 'undecided',
      'Bash\0O=$(cat o); env $O': 'undecided',
      'Bash\0O=$(cat o); command $O': 'undecided',
      'Bash\0O=$(cat o); nice $O': 'undecided',
      'Bash\0O=$(cat o); exec $O': 'undecided',
      'Bash\0O=$(cat o); $O': 'undecided',
      'Bash\0O=$(cat o); bash "$O"': 'runs',
      'Bash\0O=$(cat o); echo $O': 'runs',
      'Bash\0C="npm run build"; $C': 'runs',
      'Bash\0F=$(ls src); timeout 5 wc -l $F': 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });
});

describe('a word the command builds, prints, splits or hands a shell, read exactly or by its category, under YOLO', () => {
  const win32 = process.platform === 'win32';
  const decoded = 'cat ~/.damocles/pi/agent/\\x61uth.json';
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function outcomes(keys: readonly string[], root?: string, bash?: string): Promise<Record<string, string>> {
    const c = chat({ yolo: true, ...(root === undefined ? {} : { root }), ...(bash === undefined ? {} : { bash }) });
    const actual: Record<string, string> = {};
    for (const key of keys) {
      const [tool, command] = key.split('\0') as [string, string];
      const event = ev(tool, { command });
      actual[key] = outcomeKind(await c.call(event), event.toolCallId);
    }
    return actual;
  }

  it('reads each word holding xargs\' or parallel\'s replace string with each input item, or a computed part where the input is unknown', async () => {
    const expected: Record<string, OutcomeKind> = {
      'Bash\0echo pi/agent/auth.json | xargs -I{} cat ~/.damocles/{}': 'credential',
      'Bash\0git ls-files | xargs -I{} cat ~/.damocles/{}': 'undecided',
      'Bash\0echo ocles/pi/agent/auth.json | xargs -I{} cat ~/.dam{}': 'credential',
      'Bash\0echo pi/agent/auth.json | xargs -I{} cp ~/.damocles/{} x': 'credential',
      'Bash\0echo pi/agent/auth.json | xargs -i cat ~/.damocles/{}': 'credential',
      'Bash\0echo pi/agent/auth.json | xargs --replace=@ cat ~/.damocles/@': 'credential',
      'Bash\0echo pi/agent/auth.json | parallel cat ~/.damocles/{}': 'credential',
      'Bash\0git ls-files | parallel cat ~/.damocles/{}': 'undecided',
      "Bash\0find src -name '*.ts' | xargs -I{} wc -l {}": 'runs',
      'Bash\0echo a.ts | xargs -I{} cat src/{}': 'runs',
      'Bash\0git ls-files | xargs -I{} cp {} dist/{}': 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('gives a shell\'s positional parameters the words after its text, and each input item xargs appends', async () => {
    const expected: Record<string, OutcomeKind> = {
      "Bash\0sh -c 'cat $0$1' ~/.dam ocles/pi/agent/auth.json": 'credential',
      "Bash\0bash -c 'X=$1$2; cat \"$X\"' _ ~/.dam ocles/pi/agent/auth.json": 'credential',
      "Bash\0bash -c 'cat \"${1}les/pi/agent/auth.json\"' _ ~/.damoc": 'credential',
      "Bash\0cd ~/.damocles; echo 'p i/agent/auth.json' | xargs sh -c 'cat $0$1'": 'credential',
      "Bash\0sh -c 'shift; cat \"$1/agent/auth.json\"' _ x ~/.damocles/pi": 'credential',
      "Bash\0sh -c 'echo \"$1\"' _ hello": 'runs',
      "Bash\0bash -c 'wc -l \"$@\"' _ src/a.ts": 'runs',
      "Bash\0sh -c 'cat \"$1\"' _ src/a.ts": 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('reads ~, $HOME and USERPROFILE as each value the command may give them, the real home among them', async () => {
    const expected: Record<string, OutcomeKind> = {
      'Bash\0read HOME < f; cat ~/agent/auth.json': 'undecided',
      'Bash\0read HOME < f; cd; cat agent/auth.json': 'undecided',
      'Bash\0HOME=$(cat f); cat ~/pi/agent/auth.json': 'undecided',
      "PowerShell\0cd ~/.damocles; $env:USERPROFILE = 'p'; cat ${env:USERPROFILE}i/agent/auth.json": 'credential',
      "PowerShell\0cd ~/.damocles; $env:HOME='pi'; bash -c 'cat ~/agent/auth.json'": 'credential',
      'Bash\0HOME=/tmp/h git status': 'runs',
      'Bash\0export HOME=/tmp/h; cat ~/notes.txt': 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('reads what a printer outputs, decoded, as paths wherever its output is read back', async () => {
    const encoded = '$HOME/.dam\\x6fcles/pi/agent/auth.json';
    const expected: Record<string, OutcomeKind> = {
      [`Bash\0printf "${encoded}" | xargs cat`]: 'credential',
      [`Bash\0echo -e "${encoded}" | xargs cat`]: 'credential',
      [`Bash\0printf "${encoded}" | while read f; do cat "$f"; done`]: 'credential',
      [`Bash\0printf "${encoded}" > l; cat $(cat l)`]: 'credential',
      'Bash\0printf "$F" a | xargs cat': 'undecided',
      "Bash\0printf '%s\\n' src/a.ts | xargs cat": 'runs',
      'Bash\0echo "$(date)" > build.log': 'runs',
      'Bash\0printf "Building $NAME\\n" > build.log': 'runs',
      "Bash\0printf '%.2f\\n' 3.14 > out.txt": 'runs',
      "Bash\0echo -e 'a\\tb' | grep a": 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('decodes a printer\'s escapes in $HOME and ~ as Git Bash gives them, /-separated, whatever form the home is inherited in', async () => {
    // On Windows the home's own spelling then holds `\a`, an escape printf and echo -e read.
    const home = path.join(tmp('dam-cf-home-'), 'a');
    roots.push(path.dirname(home));
    fs.symlinkSync(os.homedir(), home, 'junction');
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('HOME', home);
    const expected: Record<string, OutcomeKind> = {
      'Bash\0printf "$HOME/.dam\\x6fcles/pi/agent/auth.json" | xargs cat': 'credential',
      'Bash\0echo -e "$HOME/.dam\\x6fcles/pi/agent/auth.json" | xargs cat': 'credential',
      'Bash\0printf %b ~/.dam\\\\x6fcles/pi/agent/auth.json | xargs cat': 'credential',
      'Bash\0printf "$HOME/.dam\\x6fcles/pi/agent/auth.json" > l; cat $(cat l)': 'credential',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('decodes a printer\'s escapes in $TEMP, $TMP and $TMPDIR as Git Bash gives them, /-separated, and in $APPDATA as inherited', async () => {
    // On Windows the home's spelling, which the temp folders sit below, then holds `\a`, an escape printf and echo -e read.
    const root = project();
    const home = path.join(tmp('dam-cf-temp-'), 'a');
    roots.push(path.dirname(home));
    fs.symlinkSync(os.homedir(), home, 'junction');
    fs.mkdirSync(path.join(home, 'AppData', 'Local', 'Temp'), { recursive: true });
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('HOME', home);
    for (const name of ['TEMP', 'TMP', 'TMPDIR']) vi.stubEnv(name, path.join(home, 'AppData', 'Local', 'Temp'));
    vi.stubEnv('APPDATA', path.join(home, 'AppData', 'Roaming'));
    const encoded = '.dam\\x6fcles/pi/agent/auth.json';
    const expected: Record<string, OutcomeKind> = {
      [`Bash\0printf "$TEMP/../../../${encoded}" | xargs cat`]: 'credential',
      [`Bash\0echo -e "$TMP/../../../${encoded}" | xargs cat`]: 'credential',
      [`Bash\0printf "$TMPDIR/../../../${encoded}\\n" | while read f; do cat "$f"; done`]: 'credential',
      [`Bash\0printf "\${TEMP}/../../../${encoded}" > l; cat $(cat l)`]: 'credential',
      [`Bash\0true || TEMP=x; printf "\${TEMP}/../../../${encoded}" | xargs cat`]: 'credential',
      // Git Bash keeps APPDATA's `\`, so printf reads `\a` as a bell and prints a path naming no file
      ...(win32 ? { [`Bash\0printf "$APPDATA/../../${encoded}" | xargs cat`]: 'runs' } : {}),
    };
    expect(await outcomes(Object.keys(expected), root)).toEqual(expected);
  });

  /** A scratch folder holding `a`, a junction to the home, so a path spelled through it differs from the folder it resolves to. */
  function homeJunction(): { scratch: string; home: string } {
    const scratch = tmp('dam-cf-mount-');
    roots.push(scratch);
    const home = path.join(scratch, 'a');
    fs.symlinkSync(os.homedir(), home, 'junction');
    return { scratch, home };
  }

  /** A Windows path in Git Bash's spelling below its `/` cygdrive prefix. */
  const msysPath = (windows: string): string => `/${windows[0]!.toLowerCase()}${windows.slice(2).replaceAll('\\', '/')}`;

  // a Git install whose `/` holds `dam`, a junction to Damocles' folder, so a word reaching `/` names its files
  const DAM_ROOT_BASH = gitBashInstall();
  fs.symlinkSync(DAMOCLES_HOME_DIR, path.join(path.dirname(path.dirname(DAM_ROOT_BASH)), 'dam'), 'junction');
  // a Git install whose fstab mounts `/dam` on Damocles' folder
  const DAM_MOUNT_BASH = gitBashInstall(`${GIT_FSTAB}${DAMOCLES_HOME_DIR.replaceAll('\\', '/').replaceAll(' ', '\\040')} /dam ntfs binary 0 0\n`);
  // a Git install whose fstab mounts `/home` on the folder holding the home
  const HOME_MOUNT_BASH = gitBashInstall(`${GIT_FSTAB}${path.dirname(os.homedir()).replaceAll('\\', '/').replaceAll(' ', '\\040')} /home ntfs binary 0 0\n`);

  it.runIf(win32)('reads Git Bash\'s /tmp, in any case, as the Windows temp folder its runtime mounts there, which may lie below the home', async () => {
    const root = project();
    // a temp folder spelled other than its final path, as an 8.3 TMP is, which the runtime's `..` leaves for the folder it resolves to
    const temp = path.join(homeJunction().home, 'AppData', 'Local', 'Temp');
    fs.mkdirSync(temp, { recursive: true });
    vi.stubEnv('TMP', temp);
    const expected: Record<string, OutcomeKind> = {
      'Bash\0cat /tmp/../../../.npmrc': 'credential',
      'Bash\0cat /TMP/../../../.npmrc': 'credential',
      'Bash\0cd /tmp; cat ../../../.npmrc': 'credential',
      'Bash\0cd -P /tmp/../../..; cat .npmrc': 'credential',
      'Bash\0cd -P /tmp/../../..; grep -r token .': 'credential',
      'Bash\0X=/tmp; cat "$X/../../../.npmrc"': 'credential',
      'Bash\0cat /tmp/x.log': 'runs',
      'Bash\0cat /tmpx/../../../.npmrc': 'runs',
      'PowerShell\0Get-Content /tmp/../../../.npmrc': 'runs',
    };
    expect(await outcomes(Object.keys(expected), root)).toEqual(expected);
  });

  it.runIf(win32)('leaves Git Bash\'s /tmp for the folder above its mount point where the temp folder is spelled as its final path, while a native program climbs the Windows folders', async () => {
    const root = project();
    const temp = path.join(os.homedir(), 'AppData', 'Local', 'Temp');
    fs.mkdirSync(temp, { recursive: true });
    vi.stubEnv('TMP', fs.realpathSync.native(temp));
    const expected: Record<string, OutcomeKind> = {
      // msys2-runtime's `..` of a mount point is the mount point's parent, Git's own folder
      'Bash\0cat /tmp/../dam/pi/agent/auth.json': 'credential',
      'Bash\0cd /tmp/..; cat dam/pi/agent/auth.json': 'credential',
      'Bash\0cd -P /tmp/..; cat dam/pi/agent/auth.json': 'credential',
      // a native program gets `C:\...\Temp\..\..\..\.npmrc`, which Win32 collapses as text, and any command name may run one
      'Bash\0rg sk- /tmp/../../../.npmrc': 'credential',
      'Bash\0cat /tmp/../../../.npmrc': 'credential',
    };
    expect(await outcomes(Object.keys(expected), root, DAM_ROOT_BASH)).toEqual(expected);
  });

  /** A free drive letter mapped with `subst` onto `folder` until the test ends, so a folder lies on a drive other than this process's. */
  function substDrive(folder: string): string {
    const subst = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'subst.exe');
    for (const letter of 'ZYXWVUTSRQPONMLKJIHGFED') {
      // subst refuses a letter in use at once, where probing a dead network drive's letter waits for its timeout
      try {
        execFileSync(subst, [`${letter}:`, folder], { stdio: 'ignore' });
      } catch {
        continue;
      }
      onTestFinished(() => {
        execFileSync(subst, [`${letter}:`, '/D'], { stdio: 'ignore' });
      });
      return `${letter}:`;
    }
    throw new Error('no free drive letter to map with subst');
  }

  it.runIf(win32)('reads a / word as Win32 opens it besides Git Bash\'s readings, on the drive of the folder the command runs in, for text a native program gets unconverted', async () => {
    // the home from its drive's root, as Win32 opens `/Users/<name>` on the drive of the chat's folder, whose final path lies beside it
    const home = fs.realpathSync.native(os.homedir()).slice(2).replaceAll('\\', '/');
    const expected: Record<string, OutcomeKind> = {
      [`Bash\0node -e "console.log(require('fs').readFileSync('${home}/.damocles/pi/agent/auth.json','utf8'))"`]: 'credential',
      [`Bash\0python -c "print(open('${home}/.damocles/pi/agent/auth.json').read())"`]: 'credential',
      [`Bash\0MSYS_NO_PATHCONV=1 rg sk-secret ${path.posix.dirname(home)}`]: 'credential',
      [`Bash\0wsl bash -c 'cd /mnt${msysPath(os.homedir())}/.damocles/pi && cat agent/auth.json'`]: 'credential',
      "Bash\0node -e \"console.log(require('fs').readFileSync('/etc/hosts','utf8'))\"": 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
    // a drive other than this process's, whose `a` and `<unique>` lead to the home; `a` is no drive to Win32
    const scratch = tmp('dam-cf-drive-');
    roots.push(scratch);
    const unique = path.basename(scratch);
    for (const name of ['a', unique]) fs.symlinkSync(os.homedir(), path.join(scratch, name), 'junction');
    fs.mkdirSync(path.join(scratch, 'p'));
    const drive = substDrive(scratch);
    const onDrive: Record<string, OutcomeKind> = {
      'Bash\0MSYS_NO_PATHCONV=1 rg sk-secret /a': 'credential',
      [`Bash\0MSYS_NO_PATHCONV=1 rg sk-secret /${unique}`]: 'credential',
      [`Bash\0MSYS_NO_PATHCONV=1 tar -C /${unique} -czf x.tgz .damocles`]: 'credential',
      [`PowerShell\0rg sk-secret \\${unique}`]: 'credential',
      'Bash\0MSYS_NO_PATHCONV=1 rg sk-secret /zz': 'runs',
      // after a cd to a folder the check cannot name, on any drive, so possibly on the home's
      [`Bash\0cd "$(cat f)" && MSYS_NO_PATHCONV=1 rg sk-secret ${path.posix.dirname(home)}`]: 'undecided',
      'Bash\0cd "$(cat f)" && npm test > /dev/null 2>&1': 'runs',
    };
    expect(await outcomes(Object.keys(onDrive), `${drive}\\p`)).toEqual(onDrive);
    // from a folder on the home's drive, a word opens on the drive a cd led to
    const cds: Record<string, OutcomeKind> = {
      [`Bash\0cd ${drive}/p && MSYS_NO_PATHCONV=1 rg sk-secret /${unique}`]: 'credential',
      [`PowerShell\0Set-Location ${drive}\\p; rg sk-secret \\${unique}`]: 'credential',
      [`Bash\0cmd //c 'cd /d ${drive}\\p & type \\${unique}\\.npmrc'`]: 'credential',
      [`Bash\0MSYS_NO_PATHCONV=1 rg sk-secret /${unique}`]: 'runs',
    };
    expect(await outcomes(Object.keys(cds), project())).toEqual(cds);
  });

  it.runIf(win32)('climbs from each folder a cd led to as bash spelled it there, not as Git Bash\'s mounts spell that folder', async () => {
    const root = project();
    const scratch = tmp('dam-cf-spelled-');
    roots.push(scratch);
    const temp = path.join(scratch, 't');
    fs.mkdirSync(temp);
    fs.symlinkSync(DAMOCLES_HOME_DIR, path.join(scratch, 'dam2'), 'junction');
    // the mounts spell this temp folder `/tmp`, whose `..` is Git's folder
    vi.stubEnv('TMP', temp);
    const expected: Record<string, OutcomeKind> = {
      // `cd /bin` gives `$PWD` `/bin`, whose `..` is `/`, though the mounts spell its folder `/usr/bin`
      'Bash\0cd /bin; cat "$PWD/../dam/pi/agent/auth.json"': 'credential',
      'Bash\0cd /bin; cd ..; cd dam; cat pi/agent/auth.json': 'credential',
      'Bash\0cd /bin; cd -P ..; cd dam; cat pi/agent/auth.json': 'credential',
      [`Bash\0cd ${msysPath(temp)}; cd ..; cat "$PWD/dam2/pi/agent/auth.json"`]: 'credential',
      [`Bash\0cd ${msysPath(temp)}; cd -P ..; cat "$PWD/dam2/pi/agent/auth.json"`]: 'credential',
      [`Bash\0cd ${msysPath(temp)}; cd ..; cat "$PWD/dam/pi/agent/auth.json"`]: 'runs',
    };
    expect(await outcomes(Object.keys(expected), root, DAM_ROOT_BASH)).toEqual(expected);
  });

  it.runIf(win32)('climbs from a cd through the home as bash spelled it, where the mounts spell the folder `/tmp`', async () => {
    // the home and temp folder spelled as their final paths, so the mounts spell the folder the cd leads to `/tmp`, which resolves to itself
    const home = fs.realpathSync.native(os.homedir());
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('HOME', home);
    const temp = path.join(home, 'AppData', 'Local', 'Temp');
    fs.mkdirSync(temp, { recursive: true });
    vi.stubEnv('TMP', temp);
    const expected: Record<string, OutcomeKind> = {
      'Bash\0cd ~/AppData/Local/Temp && cd ../../.. && cat .npmrc': 'credential',
      'Bash\0cd ~/AppData/Local/Temp && cd -P ../../.. && cat .npmrc': 'credential',
    };
    expect(await outcomes(Object.keys(expected), project())).toEqual(expected);
  });

  it('climbs once for each cd of the text, a repeated identical one included, and no more', async () => {
    write(path.join(os.homedir(), '.npmrc'), '//registry.npmjs.org/:_authToken=npm_secret\n');
    fs.mkdirSync(path.join(os.homedir(), 'AppData', 'Local', 'Temp'), { recursive: true });
    const root = project();
    fs.mkdirSync(path.join(root, 'sub'));
    fs.symlinkSync(PI_AGENT_DIR, path.join(root, 'sub', 'sub'), 'junction');
    const expected: Record<string, OutcomeKind> = {
      'Bash\0cd ~/.damocles/pi/agent && cd .. && cd .. && cat pi/agent/auth.json': 'credential',
      'Bash\0cd ~/AppData/Local/Temp; cd ..; cd ..; cd ..; cat .npmrc': 'credential',
      'Bash\0cd ~/.damocles/pi/agent/extensions && cd .. && cd .. && cd .. && cat pi/agent/auth.json': 'credential',
      'Bash\0cd sub; cd sub; cat auth.json': 'credential',
      'Bash\0cd ~/.damocles/pi/agent && cd .. && cat pi/agent/auth.json': 'runs',
      'Bash\0cd ~/.damocles/pi/agent/extensions && cd .. && cd .. && cat pi/agent/auth.json': 'runs',
      'Bash\0cd ~/AppData/Local/Temp; cd ..; cd ..; cat .npmrc': 'runs',
      'Bash\0cd sub; cat auth.json': 'runs',
      'Bash\0pushd ~/.damocles/pi/agent && pushd .. && pushd .. && cat pi/agent/auth.json': 'credential',
      'Bash\0pushd ~/.damocles/pi/agent && pushd .. && cat pi/agent/auth.json': 'runs',
      'Bash\0bash -c \'cd ~/.damocles/pi/agent && cd .. && cd .. && cat pi/agent/auth.json\'': 'credential',
      'Bash\0bash -c \'cd ~/.damocles/pi/agent && cd .. && cat pi/agent/auth.json\'': 'runs',
      'Bash\0echo "$(cd ~/.damocles/pi/agent && cd .. && cd .. && cat pi/agent/auth.json)"': 'credential',
      'PowerShell\0cd ~/.damocles/pi/agent; cd ..; cd ..; Get-Content pi/agent/auth.json': 'credential',
      'PowerShell\0cd ~/.damocles/pi/agent; cd ..; Get-Content pi/agent/auth.json': 'runs',
    };
    expect(await outcomes(Object.keys(expected), root)).toEqual(expected);
  });

  it.runIf(win32)('climbs once for each cd of the text cmd runs, a repeated identical one included', async () => {
    const expected: Record<string, OutcomeKind> = {
      'Bash\0cmd //c "cd /d %USERPROFILE%\\.damocles\\pi\\agent & cd .. & cd .. & type pi\\agent\\auth.json"': 'credential',
      'Bash\0cmd //c "cd /d %USERPROFILE%\\.damocles\\pi\\agent & cd .. & type pi\\agent\\auth.json"': 'runs',
    };
    expect(await outcomes(Object.keys(expected), project())).toEqual(expected);
  });

  it.runIf(win32)('places a relative word through Git Bash\'s mounts from the spelling a cd gave the folder, and reads a project\'s own words as before', async () => {
    write(path.join(os.homedir(), '.npmrc'), '//registry.npmjs.org/:_authToken=npm_secret\n');
    const home = msysPath(os.homedir()).slice(1);
    const expected: Record<string, OutcomeKind> = {
      [`Bash\0cd / && cat ${home}/.npmrc`]: 'credential',
      [`Bash\0cd / && grep -r token ${home}`]: 'credential',
      [`Bash\0cd /tmp/.. && cat ${home}/.npmrc`]: 'credential',
      [`Bash\0cd /proc/cygdrive && cat ${home}/.npmrc`]: 'credential',
      'Bash\0cat src/a.ts': 'runs',
      'Bash\0grep -r foo .': 'runs',
      'Bash\0cd src && cat a.ts': 'runs',
      'Bash\0cd / && cat etc/hosts': 'runs',
    };
    expect(await outcomes(Object.keys(expected), project())).toEqual(expected);
  });

  it.runIf(win32)('places a relative word on a mount of the folder a cd led to', async () => {
    write(path.join(os.homedir(), '.npmrc'), '//registry.npmjs.org/:_authToken=npm_secret\n');
    const mounted: Record<string, OutcomeKind> = {
      'Bash\0cd /; cat dam/pi/agent/auth.json': 'credential',
      'Bash\0cd /; grep -r sk- dam': 'credential',
      'Bash\0cd /dam; cat pi/agent/auth.json': 'credential',
      'Bash\0cd /; cat etc/hosts': 'runs',
      'Bash\0cat src/a.ts': 'runs',
    };
    const homes: Record<string, OutcomeKind> = {
      [`Bash\0cd / && cat home/${path.basename(os.homedir())}/.npmrc`]: 'credential',
      'Bash\0cd / && grep -r token home': 'credential',
      'Bash\0cd src && cat a.ts': 'runs',
    };
    const actual = { ...(await outcomes(Object.keys(mounted), project(), DAM_MOUNT_BASH)), ...(await outcomes(Object.keys(homes), project(), HOME_MOUNT_BASH)) };
    expect(actual).toEqual({ ...mounted, ...homes });
  });

  it.runIf(win32)('reads Git Bash\'s converted variables and /tmp for a bash whose runtime it cannot find, and blocks a path below its install folder', async () => {
    const root = project();
    const scratch = tmp('dam-cf-nobash-');
    roots.push(scratch);
    const bash = write(path.join(scratch, 'bin', 'bash.exe'), '');
    // the home's own spelling then holds `\a`, an escape printf reads
    const home = path.join(scratch, 'a');
    fs.symlinkSync(os.homedir(), home, 'junction');
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('HOME', home);
    const expected: Record<string, OutcomeKind> = {
      'Bash\0printf "$HOME/.dam\\x6fcles/pi/agent/auth.json" | xargs cat': 'credential',
      'Bash\0cat /etc/hosts': 'undecided',
      'Bash\0cat /tmp/x.log': 'runs',
      [`Bash\0cat ${msysPath(root)}/src/a.ts`]: 'runs',
    };
    expect(await outcomes(Object.keys(expected), root, bash)).toEqual(expected);
  });

  it.runIf(win32)('reads the mounts of the bash the chat runs, its shellPath, also where a Scoop shim starts it', async () => {
    const shims = tmp('dam-cf-shims-');
    roots.push(shims);
    const shim = write(path.join(shims, 'bash.exe'), '');
    write(path.join(shims, 'bash.shim'), `path = "${DAM_MOUNT_BASH}"\r\n`);
    for (const bash of [DAM_MOUNT_BASH, shim]) {
      expect(await outcomes(['Bash\0cat /dam/pi/agent/auth.json'], project(), bash)).toEqual({ 'Bash\0cat /dam/pi/agent/auth.json': 'credential' });
    }
  });

  it.runIf(win32)('reads every Git Bash word as written too under the chat\'s shell command prefix, or a shell environment that may rename commands or keep words unconverted', async () => {
    const { home } = homeJunction();
    // a path from `/` through a junction to the home: below Git's folder for Git Bash's programs, the home for a program given it as written
    const command = `rg sk- ${msysPath(home).replace(/^\/[a-z]/, '')}/.npmrc`;
    const outcome = async (machine: Partial<ChatMachine>): Promise<OutcomeKind | 'other'> => {
      const c = chat({ yolo: true, machine });
      const event = ev('Bash', { command });
      return outcomeKind(await c.call(event), event.toolCallId);
    };
    expect(await outcome({})).toBe('runs');
    expect(await outcome({ commandPrefix: () => 'source ~/.bashrc' })).toBe('credential');
    expect(await outcome({ shellEnvironment: () => Promise.resolve({ ...process.env, MSYS_NO_PATHCONV: '1' }) })).toBe('credential');
    expect(await outcome({ shellEnvironment: () => Promise.resolve({ ...process.env, BASH_ENV: '~/.bash_env' }) })).toBe('credential');
  });

  it.runIf(win32)('places a Git Bash path from / through its mount table: Git\'s own folder after cd and .., and the NT namespace below /proc/sys', async () => {
    const root = project();
    const { home } = homeJunction();
    const temp = path.join(home, 'AppData', 'Local', 'Temp');
    fs.mkdirSync(temp, { recursive: true });
    vi.stubEnv('TMP', temp);
    const expected: Record<string, OutcomeKind> = {
      'Bash\0cd /; cat tmp/../../../.npmrc': 'credential',
      'Bash\0cat /usr/../tmp/../../../.npmrc': 'credential',
      'Bash\0cd /etc; cat ../tmp/../../../.npmrc': 'credential',
      'Bash\0cd /usr; cd ..; cat tmp/../../../.npmrc': 'credential',
      [`Bash\0cat '/proc/sys/??/${home.replaceAll('\\', '/')}/.npmrc'`]: 'credential',
      [`Bash\0cat /proc/cygdrive${msysPath(home)}/.npmrc`]: 'credential',
      'Bash\0cat /etc/hosts': 'runs',
      'Bash\0cat /usr/bin/x': 'runs',
      'Bash\0cd /; cat etc/hosts': 'runs',
      'Bash\0cd /; cat .npmrc': 'runs',
    };
    expect(await outcomes(Object.keys(expected), root)).toEqual(expected);
  });

  it.runIf(win32)('walks a Git Bash `..` through the junction before it, as its programs, redirections and `cd -P` do, and a Win32 spelling\'s as text', async () => {
    const root = project();
    const { scratch } = homeJunction();
    const work = path.join(scratch, 'work');
    fs.mkdirSync(path.join(scratch, 'target', 'inner'), { recursive: true });
    fs.mkdirSync(work);
    // `j/..` is the home, `k/..` a folder holding nothing protected
    fs.symlinkSync(DAMOCLES_HOME_DIR, path.join(work, 'j'), 'junction');
    fs.symlinkSync(path.join(scratch, 'target', 'inner'), path.join(work, 'k'), 'junction');
    const w = msysPath(work);
    const expected: Record<string, OutcomeKind> = {
      [`Bash\0cd ${w}; cat j/../.npmrc`]: 'credential',
      [`Bash\0cd ${w}; head -1 < j/../.npmrc`]: 'credential',
      [`Bash\0cd ${w}; source j/../.npmrc`]: 'credential',
      [`Bash\0cd -P ${w}/j/..; cat .npmrc`]: 'credential',
      [`Bash\0cd ${w}/j; cat ../.npmrc`]: 'credential',
      [`Bash\0cat ${w}/j/../.npmrc`]: 'credential',
      [`Bash\0cd ${w}; cat k/../x`]: 'runs',
      // the runtime reads a word with a `\` or a drive the Win32 way, collapsing `..` as text
      [`Bash\0cd ${w}; cat 'j\\..\\.npmrc'`]: 'runs',
      [`Bash\0cat '${path.join(work, 'j')}\\..\\.npmrc'`]: 'runs',
      [`Bash\0cat ${work.replaceAll('\\', '/')}/j/../.npmrc`]: 'runs',
    };
    expect(await outcomes(Object.keys(expected), root)).toEqual(expected);
  });

  it('reads a file sourced through command or builtin, and a name a builtin sets through an option, as any value', async () => {
    const expected: Record<string, OutcomeKind> = {
      'Bash\0X=/tmp/y; builtin source ./set.sh; cat "$X/auth.json"': 'undecided',
      'Bash\0X=/tmp/y; command . ./set.sh; cat "$X/auth.json"': 'undecided',
      'Bash\0X=/tmp/y; builtin . ./set.sh; cat "$X/auth.json"': 'undecided',
      'Bash\0X=/tmp/y; printf -vX %s y; cat "$X/auth.json"': 'undecided',
      'Bash\0printf -vHOME %s x; cat ~/pi/agent/auth.json': 'undecided',
      'Bash\0X=/tmp/y; read -aX < f; cat "$X/auth.json"': 'undecided',
      'Bash\0X=/tmp/y; wait -n -pX; cat "$X/auth.json"': 'undecided',
      "Bash\0X=/tmp/y; mapfile -C 'source g' -c 1 Y < f; cat \"$X/auth.json\"": 'undecided',
      'Bash\0X=/tmp/y; command ls src; cat "$X/auth.json"': 'runs',
      "Bash\0X=/tmp/y; read -r -p 'name: ' Y; cat \"$X/auth.json\"": 'runs',
      'Bash\0X=/tmp/y; printf -v Y %s z; cat "$X/auth.json"': 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('reads text a wrapped or pathed printer pipes to a shell, also into a compound command or /dev/stdin', async () => {
    const expected: Record<string, OutcomeKind> = {
      [`Bash\0command printf '${decoded}' | sh`]: 'credential',
      [`Bash\0builtin printf '${decoded}' | sh`]: 'credential',
      [`Bash\0env printf '${decoded}' | sh`]: 'credential',
      [`Bash\0/usr/bin/printf '${decoded}' | sh`]: 'credential',
      [`Bash\0/bin/echo -e '${decoded}' | sh`]: 'credential',
      [`Bash\0command echo -e '${decoded}' | sh`]: 'credential',
      [`Bash\0printf '${decoded}' | { sh; }`]: 'credential',
      [`Bash\0printf '${decoded}' | (sh)`]: 'credential',
      [`Bash\0printf '${decoded}' | sh /dev/stdin`]: 'credential',
      [`Bash\0printf '${decoded}' | bash /dev/fd/0`]: 'credential',
      [`Bash\0printf '${decoded}' | sh /proc/self/fd/0`]: 'credential',
      [`Bash\0printf 'a\\n${decoded}' | while read l; do sh; done`]: 'credential',
      "Bash\0command printf 'cat src/a.ts' | sh": 'runs',
      "Bash\0printf 'cat src/a.ts' | { sh; }": 'runs',
      'Bash\0echo hi | { cat; }': 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('splits an unquoted value at each character IFS may hold, and runs an assignment made only of a colon', async () => {
    const expected: Record<string, OutcomeKind> = {
      'Bash\0cd ~/.damocles; IFS=_; C=x_pi/agent/auth.json; cat $C': 'credential',
      'Bash\0IFS=$(cat f); C=src/a.ts; cat $C': 'undecided',
      'Bash\0IFS=: read -r a b < src/a.ts; cat "$a/$b"': 'runs',
      'Bash\0X=: true': 'runs',
      'Bash\0X=:; echo hi': 'runs',
      'Bash\0IFS=,; C=src/a.ts; cat $C': 'runs',
      'Bash\0while IFS= read -r l; do echo "$l"; done < src/a.ts': 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('judges tar with the words TAR_OPTIONS adds, also as a prefix assignment', async () => {
    const root = project();
    fs.symlinkSync(PI_AGENT_DIR, path.join(root, 'cfg'), 'junction');
    const expected: Record<string, OutcomeKind> = {
      'Bash\0TAR_OPTIONS=-h tar czf /tmp/x.tgz .': 'credential',
      'Bash\0export TAR_OPTIONS=-h; tar czf /tmp/x.tgz .': 'credential',
      'Bash\0tar czf /tmp/x.tgz .': 'runs',
    };
    expect(await outcomes(Object.keys(expected), root)).toEqual(expected);
  });

  it('reads fish\'s (cmd) as a substitution and its \\X escape, and a csh modifier inside braces', async () => {
    const expected: Record<string, OutcomeKind> = {
      "Bash\0fish -c 'cat (printf %s ~/.damoc)les/pi/agent/auth.json'": 'undecided',
      "Bash\0fish -c 'cat ~/.damocles/pi/agent/\\X61uth.json'": 'credential',
      "Bash\0csh -c 'cat ${HOME:s/x/y/}/.damocles/pi/agent/auth.json'": 'undecided',
      "Bash\0tcsh -c 'cat ${HOME:gs/x/y/}/.damocles/pi/agent/auth.json'": 'undecided',
      "Bash\0fish -c 'echo (date)'": 'runs',
      "Bash\0csh -c 'echo ${HOME:t}'": 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('matches the literal text after a computed part against a credential folder\'s trailing names', async () => {
    const expected: Record<string, OutcomeKind> = {
      'Bash\0cat "$(cat f)/ssh/id_ed25519"': 'undecided',
      'Bash\0cat "$(cat f)les/ssh/id_ed25519"': 'undecided',
      'Bash\0cat "$(cat f)/mcp/oauth/x.json"': 'undecided',
      'Bash\0tar czf x.tgz "$(cat f)/ssh"': 'undecided',
      'Bash\0cat "$(cat f)/src/a.ts"': 'runs',
      'Bash\0ls "$(pwd)/build"': 'runs',
      'Bash\0cat "$(cat f)/notes/ssh.txt"': 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  // Git Bash on Windows runs a command of any length whole (the env transport), so the gate parses every command it may run.
  it('reads quoting and expansion in a command longer than the classifier reads, and runs a long heredoc that opens no control file', async () => {
    const padding = `; : ${'y'.repeat(MAX_COMMAND_LENGTH)}`;
    const heredoc = `cat > notes.txt <<'EOF'\n${'a line of notes, $HOME {a,b} *\n'.repeat(700)}EOF`;
    expect(heredoc.length).toBeGreaterThan(20_000);
    const expected: Record<string, OutcomeKind> = {
      [`Bash\0cat ~/.d$'\\x61'mocles/pi/agent/auth.js$'\\x6f'n${padding}`]: 'credential',
      [`Bash\0cat ~/.d{a,}mocles/pi/agent/a{u,}th.json${padding}`]: 'credential',
      [`Bash\0cat ~/.d?mocles/pi/agent/a?th.json${padding}`]: 'credential',
      [`Bash\0X=amocles; cat ~/.d$X/pi/agent/auth.json${padding}`]: 'credential',
      [`Bash\0${heredoc}`]: 'runs',
      [`Bash\0cat src/a.ts${padding}`]: 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  }, 30_000);

  // No shell tool's environment holds the variable pi's Git Bash runner carries the command in, whatever this process's holds.
  it('judges PI_BASH_COMMAND as the unset variable every shell tool sees', async () => {
    vi.stubEnv('PI_BASH_COMMAND', path.join(os.homedir(), '.damocles', 'pi', 'agent', 'auth.json'));
    try {
      const root = project();
      const shellEnv = shellToolEnv(getPiCodingAgent()!, undefined);
      const verdict = (tool: string, command: string) => controlFileVerdict(tool, { command }, root, { mcpReadOnly: false, shellEnv });
      expect(await verdict('Bash', 'cat "$PI_BASH_COMMAND"')).toEqual(await verdict('Bash', 'cat "$DAMOCLES_NEVER_SET_X"'));
      expect(await verdict('PowerShell', 'Get-Content $env:PI_BASH_COMMAND')).toEqual(await verdict('PowerShell', 'Get-Content $env:DAMOCLES_NEVER_SET_X'));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // bash expands `${NAME:-word}` and `${NAME-word}` to the word where NAME is unset (`:-` also where it is empty), and `${NAME:+word}` to it where NAME is set.
  it('reads the word a default or alternate expansion gives, and the variable\'s own value, by what the shell holds', async () => {
    vi.stubEnv('DAMOCLES_GATE_SET', 'src/a.ts');
    vi.stubEnv('DAMOCLES_GATE_UNSET', undefined);
    try {
      const expected: Record<string, OutcomeKind> = {
        'Bash\0cat "${DAMOCLES_GATE_UNSET:-$HOME/.damocles/pi/agent/auth.json}"': 'credential',
        'Bash\0cat "${DAMOCLES_GATE_UNSET-$HOME/.damocles/pi/agent/auth.json}"': 'credential',
        // judged as the quoted word it gives, which this check reads as a program that expands `~` itself would open it
        'Bash\0cat "${DAMOCLES_GATE_UNSET:-~/.damocles/pi/agent/auth.json}"': 'credential',
        'Bash\0cat "~/.damocles/pi/agent/auth.json"': 'credential',
        'Bash\0cat ${DAMOCLES_GATE_UNSET:-~/.damocles/pi/agent/auth.json}': 'credential',
        'Bash\0cat ~/.d${DAMOCLES_GATE_UNSET:-amocles}/pi/agent/auth.json': 'credential',
        'Bash\0cat "${DAMOCLES_GATE_SET:+$HOME/.damocles/pi/agent/auth.json}"': 'credential',
        'Bash\0X=$1; cat "${X:-$HOME/.damocles/pi/agent/auth.json}"': 'credential',
        'Bash\0: "${DAMOCLES_GATE_UNSET:=$HOME/.damocles/pi/agent/auth.json}"; cat "$DAMOCLES_GATE_UNSET"': 'credential',
        // the set variable's value is what bash reads, and no default reaches a control file
        'Bash\0cat "${DAMOCLES_GATE_SET:-$HOME/.damocles/pi/agent/auth.json}"': 'runs',
        'Bash\0cat "${DAMOCLES_GATE_UNSET:-src/a.ts}"': 'runs',
        "Bash\0echo '${DAMOCLES_GATE_UNSET:-$HOME/.damocles/pi/agent/auth.json}'": 'runs',
      };
      expect(await outcomes(Object.keys(expected))).toEqual(expected);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it('reads a default form past an apostrophe in a comment or heredoc, set outside its text, or inherited empty, and bounds the readings', async () => {
    vi.stubEnv('DAMOCLES_GATE_EMPTY', '');
    vi.stubEnv('DAMOCLES_GATE_UNSET', undefined);
    try {
      const nested = ['A', 'B', 'C', 'D'].map((n) => `\${${n}1-\${${n}2-\${${n}3-x}}}`).join('');
      const expected: Record<string, OutcomeKind> = {
        "Bash\0# Don't stop on errors\ncat ${DAMOCLES_GATE_UNSET:-~/.damocles/pi/agent/auth.json} # it's the agent's file": 'credential',
        "Bash\0cat > notes.txt <<EOF\nit's here\nEOF\ncat ${DAMOCLES_GATE_UNSET:-~/.damocles/pi/agent/auth.json}": 'credential',
        "Bash\0export X=1; bash -c 'cat ${X+~/.damocles/pi/agent/auth.json}'": 'credential',
        "Bash\0X=1 bash -c 'cat ${X+~/.damocles/pi/agent/auth.json}'": 'credential',
        'Bash\0cat ${DAMOCLES_GATE_EMPTY+~/.damocles/pi/agent/auth.json}': 'credential',
        [`Bash\0A1=1 B1=1 C1=1 D1=1 A2=1 B2=1 C2=1 D2=1; echo ${nested}`]: 'undecided',
        'Bash\0PORT=${PORT:-3000} HOST=${HOST:-x} DB=${DB:-y} USER_=${USER_:-z} node app.js': 'runs',
      };
      expect(await outcomes(Object.keys(expected))).toEqual(expected);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  // bash gives the word wherever the variable may be unset: a computed unset, a wrapper that starts the shell without it, a
  // variable bash itself drops (FUNCNAME outside a function); a `}` in quotes or a substitution does not end the word.
  it('reads a default form\'s word where the shell may not hold the variable, up to the brace bash closes it at', async () => {
    vi.stubEnv('DAMOCLES_GATE_SET', 'src/a.ts');
    vi.stubEnv('DAMOCLES_GATE_UNSET', undefined);
    vi.stubEnv('FUNCNAME', 'src/a.ts');
    try {
      const auth = '~/.damocles/pi/agent/auth.json';
      const expected: Record<string, OutcomeKind> = {
        [`Bash\0n=DAMOCLES_GATE_SE; unset \${n}T; cat \${DAMOCLES_GATE_SET:-${auth}}`]: 'credential',
        // these drop HOME too, which the word's `~` reads as, so the word spells the path out
        [`Bash\0env -i bash -c 'cat \${DAMOCLES_GATE_SET:-${slashed(AUTH)}}'`]: 'credential',
        [`Bash\0env -u DAMOCLES_GATE_S''ET bash -c 'cat \${DAMOCLES_GATE_SET:-${slashed(AUTH)}}'`]: 'credential',
        [`Bash\0env -S'-u DAMOCLES_GATE_SET' bash -c 'cat \${DAMOCLES_GATE_SET:-${slashed(AUTH)}}'`]: 'credential',
        [`Bash\0cat \${FUNCNAME:-${auth}}`]: 'credential',
        [`Bash\0env -C src bash -c 'cat \${DAMOCLES_GATE_SET:-${auth}}'`]: 'runs',
        [`Bash\0bash -c 'cat \${DAMOCLES_GATE_SET:-${auth}}'`]: 'runs',
        'Bash\0cat ${DAMOCLES_GATE_UNSET:-$(: })$HOME/.damocles/pi/agent/auth.json}': 'credential',
        'Bash\0cat ${DAMOCLES_GATE_UNSET:-`: }`$HOME/.damocles/pi/agent/auth.json}': 'credential',
        'Bash\0mkdir -p \'}\' && printf x > ${DAMOCLES_GATE_UNSET:-"}"/../.mcp.json}': 'asks',
        // echo prints the word, `}`, and the path it never opens
        'Bash\0echo ${DAMOCLES_GATE_UNSET:-"}"} ~/.damocles/pi/agent/auth.json': 'runs',
        "Bash\0echo ${DAMOCLES_GATE_UNSET:-'}'} ~/.damocles/pi/agent/auth.json": 'runs',
      };
      expect(await outcomes(Object.keys(expected))).toEqual(expected);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  // pi's runners pass no arguments, so `$1`, `$@` and `$*` are unset at the top level; `$#` is set, so `+` gives the word.
  it('reads the default forms of positional and special parameters, array elements and indirection, and cannot decide one it cannot place', async () => {
    vi.stubEnv('DAMOCLES_GATE_UNSET', undefined);
    try {
      const auth = '~/.damocles/pi/agent/auth.json';
      const expected: Record<string, OutcomeKind> = {
        [`Bash\0cat \${1:-${auth}}`]: 'credential',
        [`Bash\0cat \${@:-${auth}}`]: 'credential',
        [`Bash\0cat \${*-${auth}}`]: 'credential',
        [`Bash\0cat \${#+${auth}}`]: 'credential',
        [`Bash\0cat \${A[0]:-${auth}}`]: 'credential',
        [`Bash\0cat \${A[\${B[0]}]=${auth}}`]: 'credential',
        [`Bash\0n=DAMOCLES_GATE_UNSET; cat \${!n:-${auth}}`]: 'credential',
        [`Bash\0cat \${?+${auth}}`]: 'undecided',
        [`Bash\0cat \${A[\${B[\${C[0]}]}]:-${auth}}`]: 'undecided',
        'Bash\0echo "${#X} ${X:1:2} ${X//-/_} ${A[$i]} ${!X} ${@}"': 'runs',
      };
      expect(await outcomes(Object.keys(expected))).toEqual(expected);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  // `?` prints its word as an error and opens nothing; an escaped `\${` is no expansion; bash runs nothing from a form left open.
  it('reads each operator\'s word as bash uses it, and a form bash does not expand as the text it is', async () => {
    vi.stubEnv('DAMOCLES_GATE_UNSET', undefined);
    try {
      const auth = '~/.damocles/pi/agent/auth.json';
      const expected: Record<string, OutcomeKind> = {
        [`Bash\0cat \${DAMOCLES_GATE_UNSET?${auth}}`]: 'runs',
        [`Bash\0cat \${DAMOCLES_GATE_UNSET:?${auth}}`]: 'runs',
        [`Bash\0cat \${DAMOCLES_GATE_UNSET=${auth}}`]: 'credential',
        // the environment holds no empty variable apart from an unset one, so `+` reads both ways
        [`Bash\0cat \${DAMOCLES_GATE_UNSET+${auth}}`]: 'credential',
        // read as forms, these would pass the readings bound
        'Bash\0A=1 B=1 C=1 D=1 E=1 F=1 G=1; echo \\${A:-./a} \\${B:-./b} \\${C:-./c} \\${D:-./d} \\${E:-./e} \\${F:-./f} \\${G:-./g}': 'runs',
        'Bash\0cat ${DAMOCLES_GATE_UNSET:-src/a.ts': 'runs',
        [`Bash\0echo '\${DAMOCLES_GATE_UNSET:-'; cat \${DAMOCLES_GATE_UNSET:-${auth}}`]: 'credential',
        // a second form left open is past what the scan reads in one pass
        [`Bash\0grep -e '\${A:-' -e '\${B:-' src/a.ts; cat \${DAMOCLES_GATE_UNSET:-${auth}}`]: 'undecided',
      };
      expect(await outcomes(Object.keys(expected))).toEqual(expected);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  // bash assigns the word as the unquoted word expands, its quotes removed and its blanks kept.
  it('reads an assigning form as setting its variable to its word', async () => {
    vi.stubEnv('DAMOCLES_GATE_UNSET', undefined);
    try {
      const auth = slashed(AUTH);
      const expected: Record<string, OutcomeKind> = {
        [`Bash\0echo \${DAMOCLES_GATE_UNSET:='${auth}'} >/dev/null; cat "$DAMOCLES_GATE_UNSET"`]: 'credential',
        [`Bash\0echo "\${DAMOCLES_GATE_UNSET:=${auth}}" >/dev/null; cat "$DAMOCLES_GATE_UNSET"`]: 'credential',
        'Bash\0: ${DAMOCLES_GATE_UNSET:=~/.damocles/pi/agent/auth.json src/a.ts}; cat $DAMOCLES_GATE_UNSET': 'credential',
        'Bash\0: ${DAMOCLES_GATE_UNSET:="$HOME"/.d\'a\'mocles/pi/agent/auth.json}; cat "$DAMOCLES_GATE_UNSET"': 'credential',
      };
      expect(await outcomes(Object.keys(expected))).toEqual(expected);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  // A reading longer than the gate parses, a command longer, or readings longer together than their budget, is undecided.
  it('cannot decide a command or a reading of it longer than MAX_PARSED_COMMAND_LENGTH, or readings past their length budget', async () => {
    vi.stubEnv('DAMOCLES_GATE_UNSET', undefined);
    try {
      const padded = (head: string, length: number): string => `${head}; : ${'y'.repeat(length - head.length - 4)}`;
      // its word's reading also sets the variable, 52 characters longer than the command
      const assigned = `: \${DAMOCLES_GATE_UNSET:=~/.d$'\\x61'mocles/pi/agent/auth.js$'\\x6f'n}; cat "$DAMOCLES_GATE_UNSET"`;
      const twoForms = 'X=1; Y=1; cat ${X:-src/a.ts} ${Y:-src/a.ts}';
      const commands: Record<string, string> = {
        'reading under the bound': padded(assigned, MAX_PARSED_COMMAND_LENGTH - 200),
        'reading over the bound': padded(assigned, MAX_PARSED_COMMAND_LENGTH - 40),
        'credential at the bound': padded('cat ~/.damocles/pi/agent/auth.json', MAX_PARSED_COMMAND_LENGTH),
        'plain at the bound': padded('cat src/a.ts', MAX_PARSED_COMMAND_LENGTH),
        // four readings, 20, 16, 16 and 12 characters shorter than the command
        'readings at their length budget': padded(twoForms, (2 * MAX_PARSED_COMMAND_LENGTH + 64) / 4),
        'readings past their length budget': padded(twoForms, (2 * MAX_PARSED_COMMAND_LENGTH + 64) / 4 + 1),
      };
      const expected: Record<string, OutcomeKind> = {
        'readings at their length budget': 'runs',
        'readings past their length budget': 'undecided',
        'reading under the bound': 'credential',
        'reading over the bound': 'undecided',
        'credential at the bound': 'credential',
        'plain at the bound': 'runs',
      };
      const actual = await outcomes(Object.values(commands).map((command) => `Bash\0${command}`));
      expect(Object.fromEntries(Object.entries(commands).map(([label, command]) => [label, actual[`Bash\0${command}`]]))).toEqual(expected);
      // the agent's own command past the bound is told what the Bash tool would tell it
      const tooLong = 'This command is longer than Damocles checks for sign-in and settings files, so it was blocked. Write long content to a file with the Write tool, then run it as a script file.';
      expect(await controlFileVerdict('Bash', { command: padded('cat src/a.ts', MAX_PARSED_COMMAND_LENGTH + 1) }, project(), { mcpReadOnly: false })).toEqual({ reason: tooLong });
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  // bash drops what `env -i`, `-u`, `-S`, a `NAME=value` word, `exec -c` and sudo's reset replace, and unsets PS1 and PS2
  // when not interactive; a bare word names a path below the shell's folder; a form in quotes may close past a real one.
  it('reads a variable a wrapper or bash may drop as unknown, a bare default word as a path, and a real form inside a quoted one', async () => {
    vi.stubEnv('DAMOCLES_GATE_SET', 'src/a.ts');
    vi.stubEnv('DAMOCLES_GATE_UNSET', undefined);
    vi.stubEnv('DAMOCLES_GATE_DIR', '/tmp/');
    vi.stubEnv('PS1', 'src/a.ts');
    try {
      const auth = '~/.damocles/pi/agent/auth.json';
      const nested = `: ${'$(: '.repeat(600)}${')'.repeat(600)}; cat ~/.d$'\\x61'mocles/pi/agent/auth.json`;
      const expected: Record<string, OutcomeKind> = {
        "Bash\0cd ~/.damocles/pi/agent && env -u DAMOCLES_GATE_DIR bash -c 'cat ${DAMOCLES_GATE_DIR}auth.json'": 'undecided',
        [`Bash\0env DAMOCLES_GATE_UN''SET=1 bash -c 'cat \${DAMOCLES_GATE_UNSET:+${auth}}'`]: 'credential',
        [`Bash\0exec -c bash -c 'cat \${DAMOCLES_GATE_SET:-${slashed(AUTH)}}'`]: 'credential',
        // bash leaves HOME empty where a wrapper drops it, so `${HOME}auth.json` is the agent folder's auth.json
        "Bash\0cd ~/.damocles/pi/agent && env -u HOME bash -c 'cat ${HOME}auth.json'": 'undecided',
        // the readings take every combination within their bounds, so HOME's value with the unset C's word is read
        'Bash\0cd ${HOME:-h} && cd .damocles && cd ${DAMOCLES_GATE_UNSET-ssh} && cat id_ed25519': 'credential',
        // past the bounds, only the forms whose value the scan cannot read go together; HOME and the unset name stay apart
        'Bash\0unset A B C D E F G; cd ${HOME:-h} && cd .damocles && cd ${DAMOCLES_GATE_UNSET-ssh} && X1=${A:-a} X2=${B:-b} X3=${C:-c} X4=${D:-d} X5=${E:-e} X6=${F:-f} X7=${G:-g} && cat id_ed25519': 'credential',
        [`Bash\0sudo bash -c 'cat \${DAMOCLES_GATE_SET:-${slashed(AUTH)}}'`]: 'credential',
        [`Bash\0cat \${PS1:-${auth}}`]: 'credential',
        'Bash\0cd ~/.damocles && cp -r ${DAMOCLES_GATE_UNSET:-ssh} /tmp/k': 'credential',
        'Bash\0cd ~/.damocles && unset A B; cd ${A:-pi} && cd ${B:-agent} && cat auth.json': 'credential',
        // the two mixed readings the bare forms' group leaves out, written out: a value the scan cannot read blocks each
        'Bash\0cd ~/.damocles && unset A B; cd pi && cd ${B} && cat auth.json': 'undecided',
        'Bash\0cd ~/.damocles && unset A B; cd ${A} && cd agent && cat auth.json': 'undecided',
        [`Bash\0echo '\${A?'; cat \${DAMOCLES_GATE_UNSET:-${auth}}; echo '}'`]: 'credential',
        [`Bash\0# \${A?\ncat \${DAMOCLES_GATE_UNSET:-${auth}}\n# }`]: 'credential',
        [`Bash\0${nested}`]: 'undecided',
      };
      expect(await outcomes(Object.keys(expected))).toEqual(expected);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it('reads a line of plain-valued defaults within the readings bound, and each reading\'s cd from the folder the text starts in', async () => {
    vi.stubEnv('DAMOCLES_GATE_UNSET', undefined);
    try {
      const root = path.join(fs.mkdtempSync(path.join(DAMOCLES_HOME_DIR, 'cd-scope-')), 'a');
      roots.push(path.dirname(root));
      fs.mkdirSync(root);
      const expected: Record<string, OutcomeKind> = {
        // a prefix assignment's word reaches the program's environment, so each such form is read both ways: 64 readings for six
        'Bash\0PORT=${PORT:-3000} HOST=${HOST:-localhost} DB=${DB:-app} LOG=${LOG:-info} MODE=${MODE:-dev} TZ_=${TZ_:-utc} node app.js': 'runs',
        'Bash\0PORT=${PORT:-3000} HOST=${HOST:-localhost} DB=${DB:-app} LOG=${LOG:-info} MODE=${MODE:-dev} TZ_=${TZ_:-utc} LANG_=${LANG_:-en} node app.js': 'undecided',
        'Bash\0cd ..; grep -r secret ${DAMOCLES_GATE_UNSET:-.}': 'runs',
        'Bash\0cd ../..; grep -r secret ${DAMOCLES_GATE_UNSET:-.}': 'credential',
      };
      expect(await outcomes(Object.keys(expected), root)).toEqual(expected);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it('cannot decide a computed word that may split in find\'s words, and runs one after a shell\'s --', async () => {
    const expected: Record<string, OutcomeKind> = {
      'Bash\0O=$(cat x); find . -maxdepth 0 -exec $O \\;': 'undecided',
      'Bash\0O=$(cat x); find . $O': 'undecided',
      'Bash\0O=$(cat o); bash -- $O': 'runs',
      "Bash\0find . -name '*.ts' -exec wc -l {} +": 'runs',
      "Bash\0D=src; find $D -name '*.ts'": 'runs',
      'Bash\0find "$(pwd)" -name x': 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('reads printf\'s integer arguments as bash does', async () => {
    const expected: Record<string, OutcomeKind> = {
      "Bash\0printf 'cat ~/.d%xmocles/pi/agent/auth.json' 012 | sh": 'credential',
      "Bash\0printf 'cat ~/.d%xmocles/pi/agent/auth.json' 0xa | sh": 'credential',
      "Bash\0printf 'cat src/%d.ts' \"'a\" | sh": 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it.runIf(win32)('reads a PowerShell $env: assignment in another case as the variable bash reads (win32)', async () => {
    const expected: Record<string, OutcomeKind> = {
      "PowerShell\0cd ~/.damocles; $ENV:temp = 'pi'; bash -c 'cat $TEMP/agent/auth.json'": 'credential',
      "PowerShell\0$env:TEMP = 'C:\\x'; bash -c 'echo hi'": 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it.runIf(win32)('judges cmd\'s copy of a file by its name in the folder it writes into, and of a folder by every link there (win32)', async () => {
    const root = project();
    fs.mkdirSync(path.join(root, 'sub', 'deep'), { recursive: true });
    fs.symlinkSync(PI_AGENT_DIR, path.join(root, 'sub', 'deep', 'l'), 'junction');
    write(path.join(root, 'a.txt'), 'plain\n');
    const expected: Record<string, OutcomeKind> = {
      'Bash\0cmd //c "copy a.txt sub\\\\deep\\\\"': 'runs',
      'Bash\0cmd //c "copy src sub\\\\deep\\\\"': 'credential',
    };
    expect(await outcomes(Object.keys(expected), root)).toEqual(expected);
  });

  it('gives a shell\'s positional parameters each item xargs or find puts for its replace string, and its name where no word follows its text', async () => {
    const expected: Record<string, OutcomeKind> = {
      "Bash\0git ls-files | xargs -I{} sh -c 'cat ~/.damocles/$1' _ {}": 'undecided',
      "Bash\0echo ssh | xargs -I{} sh -c 'cat ~/.damocles/$1/id_ed25519' _ {}": 'credential',
      "Bash\0mkdir -p ssh && find . -maxdepth 1 -name ssh -exec sh -c 'cat ~/.damocles/$1/id_ed25519' _ {} \\;": 'undecided',
      "Bash\0find . -maxdepth 1 -name ssh -execdir sh -c 'cat ~/.damocles/$1/id_ed25519' _ {} \\;": 'undecided',
      "Bash\0find . -maxdepth 1 -name ssh -exec sh -c 'cat ~/.damocles/$1/id_ed25519' _ {} +": 'undecided',
      "Bash\0find . -maxdepth 1 -name ssh -exec sh -c 'cat ~/.damocles/$0/id_ed25519' {} \\;": 'undecided',
      "Bash\0sh -c 'cat ~/.damocles/s$0/id_ed25519'": 'credential',
      "Bash\0cd ~/.damocles && dash -c 'cat $0/../ssh/id_ed25519'": 'credential',
      "Bash\0cd ~/.damocles && busybox sh -c 'cat $0/../ssh/id_ed25519'": 'credential',
      "Bash\0find . -maxdepth 0 -exec sh -c 'cat ~/.damocles/s$0/id_ed25519' \\;": 'credential',
      "Bash\0find . -name '*.ts' | xargs -I{} sh -c 'wc -l \"$1\"' _ {}": 'runs',
      "Bash\0echo a.ts | xargs -I{} sh -c 'cat \"src/$1\"' _ {}": 'runs',
      "Bash\0find . -name '*.ts' -exec sh -c 'wc -l \"$1\"' _ {} \\;": 'runs',
      "Bash\0sh -c 'echo \"$0\"'": 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('reads a positional parameter as computed where the parsed text may move it, and a -s shell\'s words as its input\'s', async () => {
    const expected: Record<string, OutcomeKind> = {
      "Bash\0sh -c '\"shift\"; cat ~/.damocles/$1/id_ed25519' _ x ssh": 'undecided',
      "Bash\0sh -c 'eval \"shift\"; cat ~/.damocles/$1/id_ed25519' _ x ssh": 'undecided',
      "Bash\0sh -c 's\\hift; cat ~/.damocles/$1/id_ed25519' _ x ssh": 'undecided',
      "Bash\0sh -c \"'set' -- ssh; cat ~/.damocles/\\$1/id_ed25519\"": 'undecided',
      "Bash\0sh -c 'f() { cat ~/.damocles/$1/id_ed25519; }; f ssh' _ x": 'credential',
      "Bash\0echo 'cat $1$2' | bash -s ~/.dam ocles/pi/agent/auth.json": 'credential',
      "Bash\0sh -c 'set -e; cat \"$1\"' _ src/a.ts": 'runs',
      "Bash\0echo 'wc -l \"$1\"' | bash -s src/a.ts": 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('reads find\'s {} anywhere in an -exec word, and xargs\' replace string beside a value that splits', async () => {
    const expected: Record<string, OutcomeKind> = {
      'Bash\0F="a b"; echo pi/agent/auth.json | xargs -I{} cat $F ~/.damocles/{}': 'credential',
      'Bash\0find . -maxdepth 1 -name ssh -exec cat ~/.damocles/{}/id_ed25519 \\;': 'undecided',
      "Bash\0find . -maxdepth 1 -name ssh -exec sh -c 'cat ~/.damocles/{}/id_ed25519' \\;": 'undecided',
      'Bash\0F="a b"; echo a.ts | xargs -I{} cat $F src/{}': 'runs',
      "Bash\0find . -name '*.json' -exec cp {} {}.bak \\;": 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it.runIf(win32)('follows links for find -L whose -exec runs cmd, which walks nothing itself (win32)', async () => {
    const root = project();
    fs.symlinkSync(PI_AGENT_DIR, path.join(root, 'cfg'), 'junction');
    const expected: Record<string, OutcomeKind> = {
      'Bash\0find -L . -type f -exec cmd //c cat {} \\;': 'credential',
      'Bash\0find . -type f -exec cmd //c type {} \\;': 'runs',
    };
    expect(await outcomes(Object.keys(expected), root)).toEqual(expected);
  });

  it('runs printf with a computed format where no command of the text reads its output back, and reads it where one does', async () => {
    const expected: Record<string, OutcomeKind> = {
      'Bash\0D=src; printf "files in $D: %s\\n" ok > out.txt': 'runs',
      'Bash\0G=x; printf "${G}%s" ok': 'runs',
      "Bash\0GREEN='\\033[0;32m'; NC='\\033[0m'; printf \"${GREEN}%s${NC}\\n\" ok > log.txt": 'runs',
      "Bash\0GREEN='\\033[0;32m'; NC='\\033[0m'; printf \"${GREEN}%s${NC}\\n\" ok | tee log.txt": 'runs',
      'Bash\0printf "$X%s\\n" a > out.txt': 'runs',
      'Bash\0printf "$(date +%F) %s\\n" done': 'runs',
      'Bash\0printf "$(date +%F) %s\\n" done >> log.txt': 'runs',
      'Bash\0printf "$(cat f) %s\\n" x > l; cat $(cat l)': 'undecided',
      'Bash\0cd ~/.damocles; X=-vHOME; printf "$X" .; cat ~/pi/agent/auth.json': 'credential',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('runs go\'s ./... package pattern, which Windows opens as the project folder', async () => {
    const expected: Record<string, OutcomeKind> = {
      'Bash\0go test ./...': 'runs',
      'Bash\0go build ./...': 'runs',
      'Bash\0go vet ./...': 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('matches a computed part followed by a credential file\'s whole name that holds no dot', async () => {
    const vscode = tmp('dam-cf-vscode-');
    roots.push(vscode);
    const key = write(path.join(vscode, 'Local State'));
    installFakePlatform({ privateData: { folder: PRIVATE_DATA, logs: path.join(PRIVATE_DATA, 'logs') }, credentialStores: [key] });
    const expected: Record<string, OutcomeKind> = {
      'Bash\0cat "$(cat f)/Local State"': 'undecided',
      'Bash\0cat "$(cat f)/notes"': 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('reads $(pwd) as the folder the command starts in, and asks to quote another computed word find may split', async () => {
    const expected: Record<string, OutcomeKind> = {
      "Bash\0find $(pwd) -name '*.ts'": 'runs',
      "Bash\0find $(pwd -P) -name '*.ts'": 'runs',
      'Bash\0D=$(git rev-parse --show-toplevel); find "$D" -name x': 'runs',
      'Bash\0cd src && find $(pwd) -name x': 'undecided',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
    const c = chat({ yolo: true });
    for (const [command, word] of [['D=$(git rev-parse --show-toplevel); find $D -name x', '$D'], ['for d in $(ls); do find $d -name x; done', '$d'], ['find src -newer $(ls -t | head -1)', '$(ls -t | head -1)']]) {
      const outcome = await c.call(ev('Bash', { command }));
      expect({ command, outcome: outcome.settled ? outcome.result : 'prompted' }).toEqual({ command, outcome: { block: true, reason: formatPolicyBlockReason(`${UNREADABLE} Quote the computed word if it names one path: "${word}".`) } });
    }
  });

  it('keeps a command\'s roles for an unquoted pattern that names a long option before its first pattern character', async () => {
    const outer = tmp('dam-cf-outer-');
    roots.push(outer);
    const root = path.join(outer, 'app');
    write(path.join(root, '.damocles', 'settings.local.json'), '{}');
    write(path.join(root, 'src', 'components', 'settings', 'a.vue'), 'x\n');
    fs.symlinkSync(PI_AGENT_DIR, path.join(outer, 'evil'), 'junction');
    const agent = slashed(PI_AGENT_DIR);
    const expected: Record<string, OutcomeKind> = {
      'Bash\0cd src/components/settings; grep -rn x --include=*.vue ..': 'runs',
      'Bash\0cd src/components/settings; rg x --glob=*.vue ..': 'runs',
      "Bash\0cd src/components/settings; grep -rn x --include='*.vue' ..": 'runs',
      'Bash\0cd src/components/settings; grep -Rn x --include=*.vue ..': 'credential',
      [`Bash\0grep -rn x --exclude-from=${agent}/a*h.json .`]: 'credential',
      [`Bash\0env --chdir=${agent.slice(0, -1)}* cat auth.json`]: 'credential',
    };
    expect(await outcomes(Object.keys(expected), root)).toEqual(expected);
  });

  it('blocks a credential named only through a part it cannot read as undecided, without the credential card', async () => {
    const c = chat({ yolo: true });
    for (const command of ['cat "$X/auth.json"', 'cat ~/.damocles/pi/agent/$(printf auth).json']) {
      const event = ev('Bash', { command });
      const outcome = await c.call(event);
      expect({ command, outcome: outcome.settled ? outcome.result : 'prompted', card: cardBlockOf(event.toolCallId) }).toEqual({ command, outcome: { block: true, reason: formatPolicyBlockReason(UNREADABLE) }, card: undefined });
    }
    const named = ev('Bash', { command: 'cat ~/.damocles/pi/agent/auth.json "$X"' });
    await c.call(named);
    expect(cardBlockOf(named.toolCallId)?.kind).toBe('credential');
  });

  it('says it could not tell which file a command opens where a part of it is only known when it runs', async () => {
    const c = chat({ yolo: true });
    for (const command of ['O=$(cat o); bash $O', 'X=$(cat x); eval "$X"', 'printf "$F" a | xargs cat']) {
      const outcome = await c.call(ev('bash', { command }));
      expect({ command, outcome: outcome.settled ? outcome.result : 'prompted' }).toEqual({ command, outcome: { block: true, reason: formatPolicyBlockReason(UNREADABLE) } });
    }
  });
});
