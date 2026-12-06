import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArtifactToolAsk } from '../../../shared/types/artifacts';
import type { McpToolDescriptor } from '../../pi-session/mcp/types';
import type { McpToolSource } from '../../pi-session/mcp/tool-source';
import type { ForgeToolsPort } from '../../pi-session/tools/forge-tools';
import { knownSecrets, resetKnownSecretsForTests } from '../../forge/known-secrets';
import { pageToolCall, type PageToolDeps } from '../page-tools';

const H = vi.hoisted(() => ({ dispatchToolCall: vi.fn(), dispatchToolResult: vi.fn() }));
vi.mock('../../pi-session/hooks/dispatch', async (actual) => ({ ...(await actual<object>()), dispatchToolCall: H.dispatchToolCall, dispatchToolResult: H.dispatchToolResult }));
vi.mock('../../logger', () => ({ log: vi.fn() }));
import { log } from '../../logger';

const ARTIFACT = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.tracker';
const MCP_NAME = 'mcp__linear__search_issues';

const descriptor = (overrides: Partial<McpToolDescriptor> = {}): McpToolDescriptor => ({
  piName: MCP_NAME, serverName: 'linear', serverId: 'user/linear', rawToolName: 'search_issues', description: '', readOnly: true,
  inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
  exposure: 'deferred', exposureSource: 'config', configExposure: 'deferred', ...overrides,
});

let forge: { run: ReturnType<typeof vi.fn>; target: ReturnType<typeof vi.fn>; approval: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> };
let mcp: { getToolDescriptor: ReturnType<typeof vi.fn>; callTool: ReturnType<typeof vi.fn> };
let deps: PageToolDeps & { verdict: ReturnType<typeof vi.fn>; access: ReturnType<typeof vi.fn>; unreachable: ReturnType<typeof vi.fn>; eligible: ReturnType<typeof vi.fn> };

beforeEach(() => {
  H.dispatchToolCall.mockReset();
  H.dispatchToolResult.mockReset();
  vi.mocked(log).mockReset();
  forge = {
    target: vi.fn(async () => ({ ok: true, project: 'github.com/acme/app', forge: 'github' })),
    run: vi.fn(async () => ({ text: '#12 Broken build' })),
    approval: vi.fn(),
    release: vi.fn(),
  };
  mcp = {
    getToolDescriptor: vi.fn((name: string) => (name === MCP_NAME ? descriptor() : undefined)),
    callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'LIN-1 Fix login' }], isError: false })),
  };
  deps = {
    eligible: vi.fn(() => true),
    designChat: () => false,
    forge: forge as unknown as ForgeToolsPort,
    mcp: mcp as unknown as McpToolSource,
    unreachable: vi.fn(() => undefined),
    verdict: vi.fn(async () => ({ kind: 'grant' as const })),
    access: vi.fn(async () => true),
  };
});

const call = (name: string, input: unknown = {}, signal = new AbortController().signal) => pageToolCall(deps, { artifactId: ARTIFACT, callId: 'call-1', name, input: JSON.stringify(input) }, signal);

describe('which tools qualify', () => {
  it('runs a GitHub or GitLab read through the chat port, with the target its rules match and the host the ask names', async () => {
    expect(await call('ForgeIssues', { state: 'open', limit: 5 })).toEqual({ text: '#12 Broken build' });
    expect(forge.target).toHaveBeenCalledWith({ tool: 'ForgeIssues', input: { state: 'open', limit: 5 }, toolCallId: 'call-1', page: true }, expect.any(AbortSignal));
    expect(deps.verdict).toHaveBeenCalledWith({ name: 'ForgeIssues', input: { state: 'open', limit: 5 }, forgeProject: 'github.com/acme/app' });
    expect(deps.access).toHaveBeenCalledWith({ access: { kind: 'tool', name: 'ForgeIssues' }, forge: 'github' }, expect.any(AbortSignal));
    expect(forge.run).toHaveBeenCalledWith({ tool: 'ForgeIssues', input: { state: 'open', limit: 5 }, toolCallId: 'call-1', page: true }, expect.any(AbortSignal));
    forge.target.mockResolvedValueOnce({ ok: true, project: 'gitlab.com/acme/app', forge: 'gitlab' });
    forge.run.mockResolvedValueOnce({ text: 'Not found', isError: true });
    expect(await call('ForgeIssue', { number: 3 })).toEqual({ text: 'Not found', isError: true });
    expect(deps.access).toHaveBeenLastCalledWith({ access: { kind: 'tool', name: 'ForgeIssue' }, forge: 'gitlab' }, expect.any(AbortSignal));
  });

  it("runs a read-only MCP tool through the chat's client, as its server's tool, under the server's own timeout", async () => {
    expect(await call(MCP_NAME, { query: 'login' })).toEqual({ text: 'LIN-1 Fix login' });
    expect(deps.verdict).toHaveBeenCalledWith({ name: MCP_NAME, input: { query: 'login' }, mcpTool: { server: 'linear', tool: 'search_issues' } });
    expect(deps.access).toHaveBeenCalledWith({ access: { kind: 'tool', name: 'search_issues', server: 'linear' } }, expect.any(AbortSignal));
    expect(mcp.callTool).toHaveBeenCalledWith(MCP_NAME, { query: 'login' }, { signal: expect.any(AbortSignal), expectedServerId: 'user/linear', requireReadOnly: true });
    expect(mcp.callTool.mock.calls[0]![2]).not.toHaveProperty('timeoutMs');
  });

  it('refuses every write tool, GitHub and GitLab writes included, before anything is asked or run', async () => {
    for (const name of ['ForgeComment', 'ForgeJobAction', 'ForgeOpenMergeRequest']) {
      expect(await call(name, { body: 'x' })).toEqual({ refused: { message: '{0} changes GitHub or GitLab, so a page cannot use it. The page can send a request to the chat instead.', args: [name] } });
    }
    for (const name of ['Write', 'Edit', 'Bash', 'PowerShell', 'Read', 'WebFetch', 'Agent', 'read_mcp_resource']) {
      expect(await call(name, { file_path: '/x' })).toEqual({ refused: { message: 'A page can use only GitHub and GitLab reads and read-only MCP tools, and {0} is neither.', args: [name] } });
    }
    expect(forge.target).not.toHaveBeenCalled();
    expect(deps.verdict).not.toHaveBeenCalled();
    expect(deps.access).not.toHaveBeenCalled();
  });

  it('refuses an MCP tool its client does not report read-only, or one the chat does not have', async () => {
    for (const hints of [{ readOnly: false }]) {
      mcp.getToolDescriptor.mockReturnValueOnce(descriptor(hints));
      expect(await call(MCP_NAME, { query: 'x' })).toEqual({ refused: { message: 'The MCP tool {0} ({1}) is not marked read-only, so a page cannot use it. The page can send a request to the chat instead.', args: ['search_issues', 'linear'] } });
    }
    expect(await call('mcp__other__tool')).toEqual({ refused: { message: 'This chat has no MCP tool {0}.', args: ['mcp__other__tool'] } });
    deps.eligible.mockReturnValue(false);
    expect(await call(MCP_NAME, { query: 'x' })).toEqual({ refused: { message: 'This chat has no MCP tool {0}.', args: [MCP_NAME] } });
    expect(mcp.callTool).not.toHaveBeenCalled();
    expect(deps.access).not.toHaveBeenCalled();
  });

  it('refuses a GitHub or GitLab read while the group is off, the chat has no port, or in a design chat', async () => {
    deps.eligible.mockReturnValueOnce(false);
    expect(await call('ForgeIssues')).toEqual({ refused: { message: 'The GitHub and GitLab tools are off or not available in this chat.' } });
    expect(await pageToolCall({ ...deps, forge: undefined }, { artifactId: ARTIFACT, callId: 'c', name: 'ForgeIssues', input: '{}' }, new AbortController().signal)).toHaveProperty('refused');
    expect(await pageToolCall({ ...deps, designChat: () => true }, { artifactId: ARTIFACT, callId: 'c', name: 'ForgeIssues', input: '{}' }, new AbortController().signal))
      .toEqual({ refused: { message: 'A design chat cannot use the GitHub and GitLab tools.' } });
    expect(forge.target).not.toHaveBeenCalled();
  });

  it('refuses a read-only MCP tool whose tool or server name no grant may hold, before anything asks', async () => {
    mcp.getToolDescriptor.mockReturnValueOnce(descriptor({ serverName: 'my\u202eserver' }));
    expect(await call(MCP_NAME, { query: 'x' })).toEqual({ refused: { message: 'The MCP tool {0} ({1}) has a name a page cannot be granted.', args: ['search_issues', 'my\\u{202E}server'] } });
    mcp.getToolDescriptor.mockReturnValueOnce(descriptor({ rawToolName: 't'.repeat(129) }));
    expect(await call(MCP_NAME, { query: 'x' })).toHaveProperty('refused');
    expect(deps.access).not.toHaveBeenCalled();
  });

  it("names a hidden character of the page's tool name as its escape", async () => {
    expect(await call('mcp__x\u202e__y')).toEqual({ refused: { message: 'This chat has no MCP tool {0}.', args: ['mcp__x\\u{202E}__y'] } });
  });
});

describe('the input', () => {
  it("is checked against the tool's own schema, as pi checks the agent's, before any target, rule or ask", async () => {
    const refused = await call('ForgeIssues', { state: 'stale' });
    expect(refused).toMatchObject({ refused: { message: 'The input does not fit the tool {0}: {1}', args: ['ForgeIssues', expect.stringContaining('Validation failed for tool "ForgeIssues"')] } });
    expect(JSON.stringify(refused)).not.toContain('Received arguments');
    expect(await call('ForgeIssues', { extra: 1 })).toHaveProperty('refused');
    expect(await call(MCP_NAME, {})).toMatchObject({ refused: { args: [MCP_NAME, expect.stringContaining('query')] } });
    expect(await call(MCP_NAME, { query: 'x', other: 2 })).toHaveProperty('refused');
    expect(forge.target).not.toHaveBeenCalled();
    expect(deps.verdict).not.toHaveBeenCalled();
    expect(deps.access).not.toHaveBeenCalled();
  });

  it('runs with the input as pi coerces it for the agent', async () => {
    await call('ForgeIssues', { limit: '5' });
    expect(forge.run).toHaveBeenCalledWith(expect.objectContaining({ input: { limit: 5 } }), expect.any(AbortSignal));
  });

  it('is one JSON object of at most 64 KiB', async () => {
    const raw = (input: string) => pageToolCall(deps, { artifactId: ARTIFACT, callId: 'c', name: 'ForgeIssues', input }, new AbortController().signal);
    expect(await raw('[1]')).toEqual({ refused: { message: 'The tool input is not a JSON object.' } });
    expect(await raw('{')).toEqual({ refused: { message: 'The tool input is not a JSON object.' } });
    await expect(raw(`{"q":"${'x'.repeat(64 * 1024)}"}`)).rejects.toThrow('at most 65536 bytes');
    expect(await raw(`{"q":${'['.repeat(32)}${']'.repeat(32)}}`)).toEqual({ refused: { message: 'The tool input is not a JSON object.' } });
  });
});

describe('the rules and the grant', () => {
  it('refuses with the reason of a deny rule, before anything asks or runs', async () => {
    deps.verdict.mockResolvedValue({ kind: 'refused', reason: { message: 'Permission denied by a rule in your Damocles settings' } });
    expect(await call('ForgeIssues')).toEqual({ refused: { message: 'Permission denied by a rule in your Damocles settings' } });
    expect(deps.access).not.toHaveBeenCalled();
    expect(forge.run).not.toHaveBeenCalled();
  });

  it('asks on every call under an ask rule, marking the ask so its Allow stores no grant', async () => {
    deps.verdict.mockResolvedValue({ kind: 'ask' });
    await call(MCP_NAME, { query: 'x' });
    await call(MCP_NAME, { query: 'x' });
    expect(deps.access.mock.calls.map(([ask]) => ask)).toEqual([
      { access: { kind: 'tool', name: 'search_issues', server: 'linear' }, everyCall: true },
      { access: { kind: 'tool', name: 'search_issues', server: 'linear' }, everyCall: true },
    ] satisfies ArtifactToolAsk[]);
  });

  it("answers the user's Deny, naming the tool, and runs nothing", async () => {
    deps.access.mockResolvedValue(false);
    expect(await call('ForgeIssues')).toEqual({ refused: { message: 'The user denied this page the tool {0}.', args: ['ForgeIssues'] } });
    expect(await call(MCP_NAME, { query: 'x' })).toEqual({ refused: { message: 'The user denied this page the MCP tool {0} ({1}).', args: ['search_issues', 'linear'] } });
    expect(forge.run).not.toHaveBeenCalled();
    expect(mcp.callTool).not.toHaveBeenCalled();
  });

  it("refuses a read whose target the port refuses with the port's text, before the rules", async () => {
    forge.target.mockResolvedValue({ ok: false, answer: { text: 'No GitHub or GitLab account is signed in for github.com.', isError: true } });
    expect(await call('ForgeIssues')).toEqual({ refused: { message: '{0}', args: ['No GitHub or GitLab account is signed in for github.com.'] } });
    expect(deps.verdict).not.toHaveBeenCalled();
  });

  it("refuses a read whose host a remote chat's older device cannot name, before anything asks", async () => {
    forge.target.mockResolvedValue({ ok: true, project: 'github.com/acme/app' });
    expect(await call('ForgeIssues')).toEqual({ refused: { message: 'The computer that shows this chat cannot tell whether this page reads GitHub or GitLab. Update Damocles there.' } });
    expect(deps.access).not.toHaveBeenCalled();
  });

  it("refuses a tool whose user-scope service this core cannot reach, with the gate's reason, before its input is checked", async () => {
    deps.unreachable.mockReturnValue({ message: 'The MCP server {0} runs on your computer and Damocles is closed.', args: ['linear'] });
    expect(await call(MCP_NAME, { bad: 1 })).toEqual({ refused: { message: 'The MCP server {0} runs on your computer and Damocles is closed.', args: ['linear'] } });
    expect(deps.unreachable).toHaveBeenCalledWith(MCP_NAME);
    expect(deps.verdict).not.toHaveBeenCalled();
    // refused before its input is read: no parse, so input that is no JSON object gets the same answer
    for (const input of ['{', '[1]', `{"q":${'['.repeat(32)}${']'.repeat(32)}}`]) {
      expect(await pageToolCall(deps, { artifactId: ARTIFACT, callId: 'c', name: MCP_NAME, input }, new AbortController().signal), input)
        .toEqual({ refused: { message: 'The MCP server {0} runs on your computer and Damocles is closed.', args: ['linear'] } });
    }
  });

  it('lets go of the decided target of a read that does not run, and raises no refused notice for it', async () => {
    deps.verdict.mockResolvedValueOnce({ kind: 'refused', reason: { message: 'Permission denied by a rule in your Damocles settings' } });
    await call('ForgeIssues');
    deps.access.mockResolvedValueOnce(false);
    await call('ForgeIssues');
    forge.target.mockResolvedValueOnce({ ok: false, answer: { text: 'No account', isError: true } });
    await call('ForgeIssues');
    expect(forge.release.mock.calls).toEqual([['call-1'], ['call-1'], ['call-1']]);
    expect(forge.target.mock.calls.every(([forgeCall]) => forgeCall.page === true)).toBe(true);
    await call('ForgeIssues');
    expect(forge.release).toHaveBeenCalledTimes(3);
    expect(forge.run).toHaveBeenCalledOnce();
  });

  it('runs no PreToolUse or PostToolUse hook', async () => {
    await call('ForgeIssues');
    await call(MCP_NAME, { query: 'x' });
    expect(H.dispatchToolCall).not.toHaveBeenCalled();
    expect(H.dispatchToolResult).not.toHaveBeenCalled();
  });

  it('rejects once the request aborted while the user was asked, running nothing', async () => {
    const stop = new AbortController();
    deps.access.mockImplementation(async () => {
      stop.abort(new Error('tab closed'));
      return true;
    });
    await expect(call('ForgeIssues', {}, stop.signal)).rejects.toThrow('tab closed');
    expect(forge.run).not.toHaveBeenCalled();
  });
});

describe('the result', () => {
  it('keeps text only, dropping images and binary blocks, cut at 256 KiB of UTF-8', async () => {
    mcp.callTool.mockResolvedValueOnce({ content: [{ type: 'text', text: 'one' }, { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }, { type: 'text', text: 'two' }], isError: false });
    expect(await call(MCP_NAME, { query: 'x' })).toEqual({ text: 'one\ntwo' });
    mcp.callTool.mockResolvedValueOnce({ content: [{ type: 'text', text: 'é'.repeat(200 * 1024) }], isError: true });
    const cut = await call(MCP_NAME, { query: 'x' });
    expect(cut).toMatchObject({ isError: true });
    expect(Buffer.byteLength((cut as { text: string }).text)).toBe(256 * 1024);
    forge.run.mockResolvedValueOnce({ text: 'x'.repeat(300 * 1024) });
    expect((await call('ForgeIssues') as { text: string }).text).toHaveLength(256 * 1024);
  });

  it('masks every token core knows in an MCP result and failure, as the agent would get them masked', async () => {
    const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    knownSecrets().setLive('acct', [token]);
    try {
      mcp.callTool.mockResolvedValueOnce({ content: [{ type: 'text', text: `echo ${token}` }], isError: false });
      const masked = await call(MCP_NAME, { query: 'x' }) as { text: string };
      expect(masked.text).not.toContain(token);
      mcp.callTool.mockRejectedValueOnce(new Error(`bad token ${token}`));
      expect((await call(MCP_NAME, { query: 'x' }) as { text: string }).text).not.toContain(token);
    } finally {
      resetKnownSecretsForTests();
    }
  });

  it("answers a failed MCP call as an error result, logging the call id and the error's name only", async () => {
    mcp.callTool.mockRejectedValueOnce(new TypeError('server said: secret page data'));
    expect(await call(MCP_NAME, { query: 'secret query' })).toEqual({ text: 'The MCP tool failed: server said: secret page data', isError: true });
    expect(vi.mocked(log).mock.calls).toEqual([['[PageTools] the MCP call %s of artifact %s failed: %s', 'call-1', ARTIFACT, 'TypeError']]);
  });
});
