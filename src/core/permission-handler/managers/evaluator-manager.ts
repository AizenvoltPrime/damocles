import { homedir } from 'node:os';
import * as path from 'path';
import ignore from 'ignore';
import type { FileWatcher } from '../../../platform/file-watcher';
import type { Platform } from '../../../platform/platform';
import type { PermissionState } from '../state';
import type { MatchRuleOptions, McpToolIdentity } from '../types';
import type { PermissionBehavior } from '../../../shared/types/permissions';
import { fileRulePattern, loadPermissionsByPriority, PermissionRulesUnreadable, usableGitignorePattern, type FilePermissions, type LoadedPermissions, type PermissionWorkspace, type RuleFileRecords } from '../permission-settings';
import { personalFilesTrusted } from '../../worktrees/personal-config';
import { READ_ONLY_TOOLS, ORCHESTRATION_TOOLS, TOOL_EDIT, TOOL_WRITE, TOOL_READ, TOOL_GENERATE_IMAGE, TOOL_GREP, TOOL_GLOB, TOOL_LS, TOOL_WEB_FETCH, SHELL_TOOLS, FORGE_READ_TOOLS, FORGE_WRITE_TOOLS } from '../../../shared/tool-names';
import { isPlanFilePath } from '../../file-below';
import { agentArtifactFileOf } from '../../artifacts/artifact-paths';
import { canonicalPath, openedForms, pathOpenerOf, spelledPath, type PathOpener, type PathQueries } from '../../canonical-path';
import { placedReads } from '../../mapped-drives';
import { resolveReadPath, resolveReadPathAsync, resolveToCwd, type ReadRuleCover } from '../../pi-session/tools/search-tools';
import { MCP_TOOL_PREFIX } from '../../pi-session/mcp/naming';
import { matchesToolPattern } from '../../pi-session/mcp/exposure';
import { READ_MCP_RESOURCE, uriRuleCovers, type McpResourceRuleFilter } from '../mcp-resource-rule';
import { matchesWebFetchSpecifier } from '../web-fetch-rule';
import { bypassAllowed, currentPin, hostDefaultMode } from '../../client-snapshots';
import type { PermissionMode } from '../../../shared/types/settings';
import type { ClientUser } from '../../../shared/remote-user';

/** Every built-in tool that edits a file; an `Edit` rule covers each of them. */
const EDIT_RULE_TOOLS: ReadonlySet<string> = new Set([TOOL_EDIT, TOOL_WRITE, TOOL_GENERATE_IMAGE]);

/** The tools whose approval reads the file they change, so a `Read` ask rule on it makes them ask. */
const READ_ASK_EDIT_TOOLS: ReadonlySet<string> = new Set([TOOL_EDIT, TOOL_WRITE]);

/** Tools that read the files below a path; a `Read` deny or ask rule covers what they search. */
const SEARCH_TOOLS: ReadonlySet<string> = new Set([TOOL_GREP, TOOL_GLOB, TOOL_LS]);

/** `Tool` or `Tool(specifier)`, where the tool name may hold `*` wildcards. */
const RULE_SHAPE = /^([\w*-]+)(?:\((.+)\))?$/;

/** A pinned client's user rules, and the client file whose rules cannot be known. */
type ClientRules = Pick<ClientUser, 'permissionRules' | 'unreadable'>;

/** A pin with no client user rules; one shared value, since the permissions cache compares the client's rules by identity. */
const NO_CLIENT_RULES: ClientRules = Object.freeze({ permissionRules: [] });

/** Whether a rule's tool name, in which `*` matches any run of characters, names the whole of `name`; linear, since `name` can be a model-written server. */
function namesTool(ruleName: string, name: string): boolean {
  return matchesToolPattern(ruleName, name);
}

/** Whether a rule's server or tool part names `raw` as written or as Claude Code spells it (`[^A-Za-z0-9_-]` as `_`). */
function namesMcp(ruleName: string, raw: string): boolean {
  return namesTool(ruleName, raw) || namesTool(ruleName, raw.replace(/[^A-Za-z0-9_-]/g, '_'));
}

/**
 * Claude Code's `mcp__server`, `mcp__server__*` and `mcp__server__tool`, matched against the server's
 * config name and the server's own tool name, since the pi name is sanitized, truncated and hashed and
 * so can be shared by another server's tools. A rule equal to the pi name, as the renamed-tool migration
 * writes rules, names that one tool.
 */
export function matchesMcpRule(rule: string, toolName: string, mcpTool: McpToolIdentity | undefined): boolean {
  if (rule === toolName) return true;
  if (!mcpTool) return false;
  const body = rule.slice(MCP_TOOL_PREFIX.length);
  const server = body.endsWith('__*') ? body.slice(0, -3) : body.includes('__') ? null : body;
  if (server !== null) return namesMcp(server, mcpTool.server);
  return mcpRuleSplits(rule, mcpTool).length > 0;
}

/** Each `mcp__<server>__<tool>` reading of a rule under which it names `mcpTool`; either name may contain `__`. */
export function mcpRuleSplits(rule: string, mcpTool: McpToolIdentity): { server: string; tool: string }[] {
  const body = rule.slice(MCP_TOOL_PREFIX.length);
  const splits: { server: string; tool: string }[] = [];
  for (let at = body.indexOf('__'); at !== -1; at = body.indexOf('__', at + 1)) {
    const split = { server: body.slice(0, at), tool: body.slice(at + 2) };
    if (namesMcp(split.server, mcpTool.server) && namesMcp(split.tool, mcpTool.tool)) splits.push(split);
  }
  return splits;
}

/** Damocles' `mcp__<server>__read_mcp_resource(<uri pattern>)`, for a `read_mcp_resource` call naming the server and a URI. */
function matchesMcpResourceUriRule(rule: string, toolName: string, input: Record<string, unknown>, mcpTool: McpToolIdentity | undefined): boolean {
  if (toolName !== READ_MCP_RESOURCE || mcpTool?.tool !== READ_MCP_RESOURCE) return false;
  const uri = input['uri'];
  return typeof uri === 'string' && uriRuleCovers(rule, mcpTool.server, uri);
}

/** `resolve` memoized for one evaluation, which resolves the cwd and each rule's folder once per call. */
function memoized(resolve: (target: string) => string): (target: string) => string {
  const cache = new Map<string, string>();
  return (target) => {
    let value = cache.get(target);
    if (value === undefined) {
      value = resolve(target);
      cache.set(target, value);
    }
    return value;
  };
}

interface PathResolvers {
  canonical: (target: string) => string;
  spelled: (target: string) => string;
  /** The name pi's Read opens for a path (`resolveReadPath`). */
  readPath: (target: string) => string;
  /** The call's own path is matched as written, with no file system call on it (`MatchRuleOptions.pathsAsWritten`). */
  targetAsWritten: boolean;
}

const pathResolvers = (targetAsWritten = false, queries: PathQueries = placedReads().queries): PathResolvers => ({
  canonical: memoized((target) => canonicalPath(target, queries)),
  spelled: memoized((target) => spelledPath(target, queries)),
  readPath: memoized((target) => resolveReadPath(target, queries.exists)),
  targetAsWritten,
});

/** The forms of a file a file rule matches: as requested, spelled as the file system stores it, and resolved through its links. */
interface FileForms {
  readonly requested: string;
  readonly spelled: string;
  readonly canonical: string;
}

/** The `!` patterns listed after a rule for the same tool, which carve paths out of it. */
function carveOutsOf(ruleTool: string, later: readonly string[]): string[] {
  return later.flatMap((rule) => {
    const [, tool, carveOut] = rule.match(RULE_SHAPE) ?? [];
    return tool === ruleTool && carveOut?.startsWith('!') ? [carveOut.slice(1)] : [];
  });
}

export class EvaluatorManager {
  private state: PermissionState;
  private cachedPermissions: LoadedPermissions | null = null;
  private readonly ruleFiles: RuleFileRecords = new Map();
  private cachedFor: PermissionWorkspace | null = null;
  private cachedClient: ClientRules | undefined;
  private cacheTime = 0;
  private readonly CACHE_TTL_MS = 5000;
  private ruleSaves: Promise<void> = Promise.resolve();
  private settingsWatchers: FileWatcher[] = [];
  private readonly platform: Pick<Platform, 'trust' | 'fileWatchers' | 'remote' | 'notifications'>;

  /** Windows path rules for file rules: case-insensitive names and NTFS stream syntax. */
  private readonly windowsPaths: boolean;

  constructor(
    state: PermissionState,
    platform: Pick<Platform, 'trust' | 'fileWatchers' | 'remote' | 'notifications'>,
    windowsPaths: boolean = process.platform === 'win32',
  ) {
    this.state = state;
    this.platform = platform;
    this.windowsPaths = windowsPaths;
    this.setupSettingsWatcher();
  }

  /**
   * "Always allow" is saving a rule while its call already runs: the next decision waits for the write and reads the files
   * again, as a watcher may report the write late or, for a home file, never.
   */
  savingRules(save: Promise<unknown>): void {
    const saved = save.then(() => undefined, () => undefined);
    this.ruleSaves = Promise.all([this.ruleSaves, saved]).then(() => {
      this.cachedPermissions = null;
    });
  }

  private setupSettingsWatcher(): void {
    const invalidate = () => { this.cachedPermissions = null; };
    // A watcher takes a single glob, so each settings directory needs its own watcher.
    for (const pattern of ['**/.claude/settings*.json', '**/.damocles/settings*.json']) {
      const watcher = this.platform.fileWatchers.watchWorkspace(pattern);
      watcher.onDidChange(invalidate);
      watcher.onDidCreate(invalidate);
      watcher.onDidDelete(invalidate);
      this.settingsWatchers.push(watcher);
    }
  }

  async evaluate(
    toolName: string,
    input: Record<string, unknown>,
    workspacePath: string | null,
    mcpTool?: McpToolIdentity,
  ): Promise<PermissionBehavior> {
    return this.decide(toolName, input, await this.matchRule(toolName, input, workspacePath, mcpTool));
  }

  /**
   * The verdict on a call under the current mode and YOLO, given `rule`, the settings rule it matches
   * (`matchRule`). Synchronous, so an open prompt can be decided again the moment the mode changes.
   * `requiresUser`: only a deny rule or the user decides, so YOLO and an allow rule ask (PD-25). `asksUnlessRuled`: the call's
   * file path may reach a network host the chat does not live on, or it loads a page outside the chat's folders, so with no rule
   * it asks in every mode, and nothing here touches the path.
   */
  decide(toolName: string, input: Record<string, unknown>, rule: PermissionBehavior | null, requiresUser = false, asksUnlessRuled = false): PermissionBehavior {
    if (requiresUser) {
      return rule === 'deny' ? 'deny' : 'ask';
    }

    if (this.bypassing()) {
      return 'allow';
    }

    // A matching rule decides before any mode or tool default, so an ask rule prompts even for a read.
    if (rule) {
      return rule;
    }

    if (asksUnlessRuled) {
      return 'ask';
    }

    if ((toolName === TOOL_EDIT || toolName === TOOL_WRITE) && this.isPlanFile(typeof input['file_path'] === 'string' ? input['file_path'] : '')) {
      return 'allow';
    }

    // The gate's artifact rule already decided who may write it, so only the path's shape is checked here.
    if ((toolName === TOOL_EDIT || toolName === TOOL_WRITE) && this.isArtifactFile(typeof input['file_path'] === 'string' ? input['file_path'] : '')) {
      return 'allow';
    }

    // MCP tools auto-allow unless a rule says otherwise: the user's server list is their trust boundary.
    if (toolName.startsWith(MCP_TOOL_PREFIX)) {
      return 'allow';
    }

    if (READ_ONLY_TOOLS.has(toolName)) {
      return 'allow';
    }

    if (ORCHESTRATION_TOOLS.has(toolName)) {
      return 'allow';
    }

    if (this.mode() === 'acceptEdits') {
      if ((toolName === TOOL_EDIT || toolName === TOOL_WRITE || toolName === TOOL_GENERATE_IMAGE) && !this.linksOutOfCwd(typeof input['file_path'] === 'string' ? input['file_path'] : '')) {
        return 'allow';
      }
    }

    return 'ask';
  }

  /**
   * The behavior of the settings rule the call matches, or null when none does or YOLO is on. A deny in
   * any settings file wins, then an ask in any file, then an allow, so a repository's allow never
   * overrides the user's own deny or ask. `ignoreBypass` matches under YOLO too, for a call `decide`
   * gets with `requiresUser`, which YOLO does not approve and a deny rule denies. Like every rule lookup here, it throws
   * PermissionRulesUnreadable when which rules apply cannot be known.
   */
  async matchRule(toolName: string, input: Record<string, unknown>, workspacePath: string | null, mcpTool?: McpToolIdentity, options: MatchRuleOptions = {}): Promise<PermissionBehavior | null> {
    if (this.bypassing() && options.ignoreBypass !== true) {
      return null;
    }
    const permissions = await this.getPermissions(this.trustedWorkspace(workspacePath));
    // the call's paths and the rules' folders are read off the host thread
    const [behavior = null] = await placedReads().settleInWaves([(queries) =>
      this.matchAgainstPatterns(toolName, input, permissions, mcpTool, pathResolvers(options.pathsAsWritten === true, queries), options.forgeProject)]);
    return behavior;
  }

  /**
   * Whether a `Read` deny or ask rule covers a file a search lists or reads, for Grep and Glob to leave it out of a search
   * rooted above it, as `matchRule` judges a Grep of the file, in each path a Win32 program may open for it (`openedForms`).
   * Per search root, the rules' folders and the root's forms are read once off the host thread; a file the walk found below
   * the root, which lists no link, then takes the root's forms with its own path below them, and only another file is read,
   * off the thread too.
   * Nothing is covered under YOLO.
   */
  async readRuleFilter(workspacePath: string | null): Promise<ReadRuleCover> {
    if (this.bypassing()) return async () => async () => false;
    const permissions = await this.getPermissions(this.trustedWorkspace(workspacePath));
    return async (searchRoot) => {
      const cwd = this.state.sessionCwd();
      const root = path.resolve(searchRoot);
      // one search's reads; a file's forms read here are as current as the walk that found it
      const reads = placedReads();
      const [tests = []] = await reads.settleInWaves([(queries) => {
        const resolvers = pathResolvers(false, queries);
        return permissions.flatMap((file) => (['deny', 'ask'] as const).flatMap((behavior) =>
          file[behavior].flatMap((rule, index, rules) => this.readRuleTest(rule, behavior, file.root, resolvers, rules.slice(index + 1)) ?? [])));
      }]);
      if (tests.length === 0) return async () => false;
      const [rootForms] = await reads.settleInWaves([(queries) => {
        const resolvers = pathResolvers(false, queries);
        return { spelled: resolvers.spelled(root), canonical: resolvers.canonical(root) };
      }]);
      const covers = (forms: FileForms): boolean => tests.some((test) => test(forms));
      const read = async (file: string): Promise<boolean> => {
        const requested = resolveToCwd(file, cwd);
        const opened = await resolveReadPathAsync(requested);
        const [forms] = await reads.settleInWaves([(queries) => {
          const resolvers = pathResolvers(false, queries);
          return { requested, spelled: resolvers.spelled(requested), canonical: resolvers.canonical(opened) };
        }]);
        return covers(forms!);
      };
      return async (file) => {
        // ripgrep opens a name Win32 rewrites as another file, so each file it may open is judged
        const opened = openedForms(path.resolve(file));
        if (opened.length > 1) return (await Promise.all(opened.map(read))).includes(true);
        const below = path.relative(root, file);
        // a path resolveToCwd rewrites (a Unicode space) is matched as rewritten, which names another file
        const listed = below !== '' && !path.isAbsolute(below) && below !== '..' && !below.startsWith(`..${path.sep}`) && resolveToCwd(file, cwd) === path.resolve(file);
        if (!listed) return read(file);
        return covers({ requested: path.resolve(file), spelled: path.join(rootForms!.spelled, below), canonical: path.join(rootForms!.canonical, below) });
      };
    };
  }

  /**
   * Whether a `Read` ask rule covers the file an Edit or Write changes, as `matchRule` matches it. Such a call asks with no
   * preview, since a diff would read the file and a refusal before the answer would tell the model what it holds. Nothing is
   * covered under YOLO.
   */
  async readAskCovers(toolName: string, input: Record<string, unknown>, workspacePath: string | null): Promise<boolean> {
    if (this.bypassing() || !READ_ASK_EDIT_TOOLS.has(toolName)) return false;
    const permissions = await this.getPermissions(this.trustedWorkspace(workspacePath));
    const [covered = false] = await placedReads().settleInWaves([(queries) => {
      const resolvers = pathResolvers(false, queries);
      return permissions.some((file) => file.ask.some((rule, index, rules) =>
        rule.match(RULE_SHAPE)?.[1] === TOOL_READ && this.matchesPattern(toolName, input, rule, 'ask', file.root, undefined, resolvers, rules.slice(index + 1))));
    }]);
    return covered;
  }

  /**
   * Whether a deny or ask `WebFetch(specifier)` rule matches a URL, for WebFetch and ImportAsset never to contact its host on a
   * step they take by themselves (a rewrite, the reader fallback, a redirect). A bare `WebFetch` rule judges calls, not hosts.
   * Nothing is refused under YOLO.
   */
  async webHostFilter(workspacePath: string | null): Promise<(url: string) => boolean> {
    if (this.bypassing()) return () => false;
    const permissions = await this.getPermissions(this.trustedWorkspace(workspacePath));
    const hostRules = permissions.flatMap((file) => (['deny', 'ask'] as const).flatMap((behavior) => file[behavior].flatMap((rule) => {
      const [, ruleTool = '', specifier] = rule.match(RULE_SHAPE) ?? [];
      return specifier !== undefined && namesTool(ruleTool, TOOL_WEB_FETCH) ? [{ ruleTool, specifier, behavior }] : [];
    })));
    return (url) => hostRules.some(({ ruleTool, specifier, behavior }) => matchesWebFetchSpecifier(ruleTool, specifier, { url }, behavior));
  }

  /**
   * What an MCP resource list call of `toolName` leaves out: servers a deny or ask rule covers for that
   * tool, and resources a deny rule covers for `read_mcp_resource`; and the contents a read leaves out.
   * Nothing is covered under YOLO.
   */
  async mcpResourceRuleFilter(toolName: string, workspacePath: string | null): Promise<McpResourceRuleFilter> {
    if (this.bypassing()) {
      return { serverCovered: () => false, resourceDenied: () => false, resourceDenyRule: () => undefined, contentCovered: () => false };
    }
    const permissions = await this.getPermissions(this.trustedWorkspace(workspacePath));
    const resolvers = pathResolvers();
    const coveringRule = (behaviors: readonly PermissionBehavior[], tool: string, input: Record<string, unknown>, server: string): string | undefined => {
      for (const file of permissions) {
        for (const behavior of behaviors) {
          const rule = file[behavior].find((pattern, index, rules) => this.matchesPattern(tool, input, pattern, behavior, file.root, { server, tool }, resolvers, rules.slice(index + 1)));
          if (rule !== undefined) return rule;
        }
      }
      return undefined;
    };
    const resourceDenyRule = (server: string, uri: string): string | undefined => coveringRule(['deny'], READ_MCP_RESOURCE, { server, uri }, server);
    const coveredByAnotherAsk = (server: string, uri: string, readUri: string): boolean => permissions.some((file) =>
      file.ask.some((pattern, index, rules) => {
        const covers = (target: string) =>
          this.matchesPattern(READ_MCP_RESOURCE, { server, uri: target }, pattern, 'ask', file.root, { server, tool: READ_MCP_RESOURCE }, resolvers, rules.slice(index + 1));
        return covers(uri) && !covers(readUri);
      }));
    return {
      serverCovered: (server) => coveringRule(['deny', 'ask'], toolName, { server }, server) !== undefined,
      resourceDenied: (server, uri) => resourceDenyRule(server, uri) !== undefined,
      resourceDenyRule,
      contentCovered: (server, uri, readUri) => resourceDenyRule(server, uri) !== undefined || coveredByAnotherAsk(server, uri, readUri),
    };
  }

  // YOLO as set, re-checked against the pinned client's policy at each decision
  private bypassing(): boolean {
    return this.state.dangerouslySkipPermissions && bypassAllowed(this.platform);
  }

  /** The mode the pinned (else acting) client's turn runs in: a YOLO panel's turn for a client whose policy refuses bypass runs in that client's default mode for the host. */
  mode(): PermissionMode {
    if (this.state.dangerouslySkipPermissions && !bypassAllowed(this.platform)) return hostDefaultMode(this.platform) ?? this.state.permissionMode;
    return this.state.permissionMode;
  }

  /**
   * A repository's own settings files could allow anything, so they count only once the window is trusted, and its
   * personal files, a worktree chat's project's, only while personalFilesTrusted admits them. Read per call: a grant or
   * revoke changes the cache key, so the next call reloads.
   */
  private trustedWorkspace(workspacePath: string | null): PermissionWorkspace | null {
    const isTrusted = (folder: string): boolean => this.platform.trust.isTrusted(folder);
    if (workspacePath === null || !isTrusted(workspacePath)) return null;
    return { path: workspacePath, personalFiles: personalFilesTrusted(isTrusted, workspacePath) };
  }

  /** Whether `filePath`, resolved against the session cwd as the tools resolve it, is a plan file. */
  isPlanFile(filePath: string): boolean {
    return filePath !== '' && isPlanFilePath(resolveToCwd(filePath, this.state.sessionCwd()));
  }

  /** Whether `filePath`, resolved against the session cwd as the tools resolve it, is an agent file of an artifact (`agentArtifactFileOf`). */
  isArtifactFile(filePath: string): boolean {
    return filePath !== '' && agentArtifactFileOf(resolveToCwd(filePath, this.state.sessionCwd())) !== undefined;
  }

  /** Whether `filePath` is inside the cwd as written but resolves outside it through a link or junction. */
  private linksOutOfCwd(filePath: string): boolean {
    const cwd = this.state.sessionCwd();
    const requested = resolveToCwd(filePath, cwd);
    const inside = (folder: string, target: string): boolean => {
      const relative = path.relative(folder, target);
      return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
    };
    const queries = placedReads().queries;
    return inside(spelledPath(cwd, queries), spelledPath(requested, queries)) && !inside(canonicalPath(path.resolve(cwd), queries), canonicalPath(requested, queries));
  }

  /**
   * Cached per workspace, not just per age: the eight paths this resolves are half workspace-relative,
   * and a panel's handler moves to another workspace when the panel switches folder, so a hit for the
   * previous workspace would answer with another project's rules. Throws PermissionRulesUnreadable while
   * the load it answers from found a rules file it cannot read and never read.
   */
  private async getPermissions(workspace: PermissionWorkspace | null): Promise<FilePermissions[]> {
    // the turn's pinned client's user rules on a daemon's core
    const client = this.platform.remote ? (currentPin(this.platform.remote).user ?? NO_CLIENT_RULES) : undefined;
    await this.ruleSaves;
    const now = Date.now();
    let loaded = this.cachedPermissions;
    if (
      loaded === null ||
      this.cachedFor?.path !== workspace?.path ||
      this.cachedFor?.personalFiles !== workspace?.personalFiles ||
      this.cachedClient !== client ||
      (now - this.cacheTime) >= this.CACHE_TTL_MS
    ) {
      loaded = await loadPermissionsByPriority(workspace, this.ruleFiles, client, this.platform.notifications);
      this.cachedPermissions = loaded;
      this.cachedFor = workspace;
      this.cachedClient = client;
      this.cacheTime = now;
    }
    if ('unreadable' in loaded) throw new PermissionRulesUnreadable(loaded.unreadable);
    return loaded.files;
  }

  private matchAgainstPatterns(
    toolName: string,
    input: Record<string, unknown>,
    permissionsByFile: FilePermissions[],
    mcpTool: McpToolIdentity | undefined,
    resolvers: PathResolvers,
    forgeProject: string | undefined,
  ): PermissionBehavior | null {
    for (const behavior of ['deny', 'ask', 'allow'] as PermissionBehavior[]) {
      for (const filePerms of permissionsByFile) {
        const rules = filePerms[behavior];
        for (const [index, pattern] of rules.entries()) {
          if (this.matchesPattern(toolName, input, pattern, behavior, filePerms.root, mcpTool, resolvers, rules.slice(index + 1), forgeProject)) {
            return behavior;
          }
        }
      }
    }
    return null;
  }

  private matchesPattern(
    toolName: string,
    input: Record<string, unknown>,
    pattern: string,
    behavior: PermissionBehavior,
    root: string,
    mcpTool: McpToolIdentity | undefined,
    resolvers: PathResolvers,
    later: readonly string[],
    forgeProject?: string,
  ): boolean {
    // Claude Code skips an `mcp__` rule with parentheses; the URI-scoped resource form is Damocles' one exception.
    if (pattern.startsWith(MCP_TOOL_PREFIX)) {
      return /[()]/.test(pattern) ? matchesMcpResourceUriRule(pattern, toolName, input, mcpTool) : matchesMcpRule(pattern, toolName, mcpTool);
    }
    const match = pattern.match(RULE_SHAPE);
    if (!match) return false;

    const [, ruleTool = '', specifier] = match;
    const editRule = ruleTool === TOOL_EDIT && EDIT_RULE_TOOLS.has(toolName);
    const searchRule = ruleTool === TOOL_READ && behavior !== 'allow' && SEARCH_TOOLS.has(toolName);
    // A `Read` deny rule also keeps its paths from being edited or created.
    const readDenyRule = ruleTool === TOOL_READ && behavior === 'deny' && specifier !== undefined && EDIT_RULE_TOOLS.has(toolName);
    // A `Read` ask rule makes an Edit or Write of its paths ask, with no preview of the file (`readAskCovers`).
    const readAskRule = ruleTool === TOOL_READ && behavior === 'ask' && specifier !== undefined && READ_ASK_EDIT_TOOLS.has(toolName);
    if (!namesTool(ruleTool, toolName) && !editRule && !searchRule && !readDenyRule && !readAskRule) return false;
    if (!specifier) return true;

    if (SHELL_TOOLS.has(toolName)) {
      return this.matchShellSpecifier(input, specifier);
    }
    // the target the gate resolved from the chat's own repository, never an input the model wrote; a deny or ask rule may
    // glob it with `*`, an allow rule names one project exactly
    if (FORGE_READ_TOOLS.has(toolName) || FORGE_WRITE_TOOLS.has(toolName)) {
      if (forgeProject === undefined) return false;
      return behavior === 'allow' ? specifier.toLowerCase() === forgeProject.toLowerCase() : matchesToolPattern(specifier.toLowerCase(), forgeProject.toLowerCase());
    }
    const carveOuts = carveOutsOf(ruleTool, later);
    if (searchRule) {
      return this.searchedPaths(toolName, input).some(({ target, contents }) =>
        this.matchFileSpecifier(TOOL_READ, target, specifier, behavior, root, resolvers, carveOuts, pathOpenerOf(toolName), contents));
    }
    if (toolName === TOOL_READ || EDIT_RULE_TOOLS.has(toolName)) {
      const filePath = typeof input['file_path'] === 'string' ? input['file_path'] : '';
      return this.matchFileSpecifier(toolName, filePath, specifier, behavior, root, resolvers, carveOuts, pathOpenerOf(toolName));
    }
    if (toolName === TOOL_WEB_FETCH) return matchesWebFetchSpecifier(ruleTool, specifier, input, behavior);
    return false;
  }

  /**
   * What a Grep, Glob or Ls call reads, as `Read` rules see it: its root as a file, the folder's contents,
   * and the root joined with a Grep `glob` or Glob `pattern`, so a search naming a covered file matches.
   */
  private searchedPaths(toolName: string, input: Record<string, unknown>): Array<{ target: string; contents: boolean }> {
    const base = typeof input['path'] === 'string' && input['path'] ? input['path'] : '.';
    const searched = [{ target: base, contents: false }, { target: base, contents: true }];
    const named = toolName === TOOL_GREP ? input['glob'] : toolName === TOOL_GLOB ? input['pattern'] : undefined;
    if (typeof named === 'string' && named) searched.push({ target: path.resolve(resolveToCwd(base, this.state.sessionCwd()), named), contents: false });
    return searched;
  }

  private matchShellSpecifier(input: Record<string, unknown>, specifier: string): boolean {
    const command = typeof input['command'] === 'string' ? input['command'] : '';

    if (specifier.endsWith(':*')) {
      const prefix = specifier.slice(0, -2);
      return command.startsWith(prefix);
    }

    if (specifier.endsWith(' *')) {
      const prefix = specifier.slice(0, -2);
      return command.startsWith(prefix + ' ') || command === prefix;
    }

    return command === specifier;
  }

  /**
   * Matches two paths: the one the tool opens, resolved as the tool resolves it and spelled as the file
   * system stores it, and the file it resolves to through links, junctions, 8.3 names and shares of
   * this computer. Each is matched with gitignore semantics (node-ignore) relative to the rule's anchor, so a
   * rule never matches above its anchor. An allow rule needs both inside their cwd and matching there.
   * A deny or ask rule matches any form of either. `carveOuts` are the `!` patterns listed after this
   * rule for the same tool in the same list. `contents` matches the inside of the folder at `filePath`,
   * so `secrets/**` covers a search of `secrets`. `root` is the folder a `/path` rule is relative to. Each path `opener` may open
   * for the file is matched (`openedForms`): an allow rule must match every one, a deny or ask rule any.
   * See "File rules" in docs/invariants.md.
   */
  private matchFileSpecifier(
    toolName: string,
    filePath: string,
    specifier: string,
    behavior: PermissionBehavior,
    root: string,
    resolvers: PathResolvers,
    carveOuts: string[],
    opener: PathOpener,
    contents = false,
  ): boolean {
    // A `!` rule only carves paths out of the rules listed before it.
    if (!filePath || specifier.startsWith('!')) return false;
    const test = this.fileRuleTest(specifier, behavior, root, resolvers, carveOuts, contents);
    const formsOf = (requested: string): FileForms => ({
      requested,
      spelled: resolvers.targetAsWritten ? requested : resolvers.spelled(requested),
      canonical: resolvers.targetAsWritten ? requested : resolvers.canonical(toolName === TOOL_READ ? resolvers.readPath(requested) : requested),
    });
    const opened = openedForms(resolveToCwd(filePath, this.state.sessionCwd()), opener).map((form) => formsOf(path.resolve(form)));
    return behavior === 'allow' ? opened.every(test) : opened.some(test);
  }

  /**
   * `matchesPattern` of a Read of a file as a test of the file's forms, for a search to judge each file it finds by path
   * work alone: the cwd and the rule's folders are resolved now, and the test reads nothing. Undefined for a rule that
   * covers no Read.
   */
  private readRuleTest(pattern: string, behavior: 'deny' | 'ask', root: string, resolvers: PathResolvers, later: readonly string[]): ((forms: FileForms) => boolean) | undefined {
    const [, ruleTool = '', specifier] = pattern.match(RULE_SHAPE) ?? [];
    if (pattern.startsWith(MCP_TOOL_PREFIX) || specifier === undefined || !namesTool(ruleTool, TOOL_READ)) {
      return this.matchesPattern(TOOL_READ, {}, pattern, behavior, root, undefined, resolvers, later) ? () => true : undefined;
    }
    return this.fileRuleTest(specifier, behavior, root, resolvers, carveOutsOf(ruleTool, later), false);
  }

  /**
   * `matchFileSpecifier`'s rule as a test of a file's forms. It resolves the cwd and the rule's folders when built; only an
   * allow rule's test reads again, the cwd's forms.
   */
  private fileRuleTest(
    specifier: string,
    behavior: PermissionBehavior,
    root: string,
    resolvers: PathResolvers,
    carveOuts: string[],
    contents: boolean,
  ): (forms: FileForms) => boolean {
    if (specifier.startsWith('!')) return () => false;
    const cwd = this.state.sessionCwd();

    const windows = this.windowsPaths;
    const fold = (value: string): string => (windows ? value.toLowerCase() : value);
    // Claude Code matches a Windows path in POSIX form, `C:\Users` as `/c/Users`.
    const posix = (value: string): string => {
      const slashed = value.split(path.sep).join('/');
      return /^[A-Za-z]:\//.test(slashed) ? `/${slashed[0]!.toLowerCase()}${slashed.slice(2)}` : slashed;
    };
    const native = (value: string): string =>
      path.sep === '\\' && /^\/[A-Za-z](\/|$)/.test(value) ? `${value[1]!.toUpperCase()}:${value.slice(2) || '/'}`.split('/').join('\\') : value;

    const { anchor, pattern } = fileRulePattern(specifier, windows);
    // An allow rule with an unusable path never gets here: `ruleList` drops it.
    const usable = usableGitignorePattern(pattern);
    // A relative `src/**` or `src/*.ts` matches at any depth under the cwd as a deny or ask rule.
    const shaped = (relative: string): string =>
      behavior !== 'allow' && /^(?!\*\*\/)[^/]+\/[^/]+$/.test(relative.replace(/\/$/, '')) ? `**/${relative}` : relative;

    // `target` relative to `folder` in POSIX form, or null when it is not under it. Under the file system
    // root (null) a UNC path is `//server/share`; a `\\?\` or `\\.\` device path is not, as node-ignore rejects `./`.
    const under = (folder: string | null, target: string): string | null => {
      if (folder === null) {
        const slashed = posix(target).match(/^(?:\/\/(?=[^/?.])|\/(?!\/))(.*?)\/?$/);
        return slashed ? slashed[1]! : null;
      }
      const relative = path.relative(folder, target);
      return path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`) ? null : posix(relative);
    };

    // A rule's literal leading folders, resolved through links and 8.3 names, also anchor the rest of
    // the pattern, so a rule written through a link covers the real location. On Windows a `//` rule's
    // folders resolve only from a drive (`//c/...`): `/tmp` is no Windows path.
    const base = anchor === 'root' ? null : anchor === 'home' ? homedir() : anchor === 'settings' ? root : cwd;
    const segments = (anchor === 'cwd' ? pattern : pattern.slice(1)).split('/');
    const last = segments.length - (segments[segments.length - 1] === '' ? 2 : 1);
    let literal = 0;
    while (literal < last && segments[literal] !== '' && !/[*?[\\]/.test(segments[literal]!)) literal++;
    if (base === null && path.sep === '\\' && !/^[A-Za-z]$/.test(segments[0]!)) literal = 0;
    const folder = segments.slice(0, literal).join('/');
    const rest = `/${segments.slice(literal).join('/')}`;
    const linked = folder === '' ? base : base === null ? native(`/${folder}`) : path.join(base, folder);

    // Each view is a folder and the pattern relative to it; the second and third are spelled and canonical.
    type View = { folder: string | null; pattern: string };
    let views: View[];
    if (anchor === 'cwd') {
      const relative = usable ? shaped(pattern) : pattern;
      const cwds = [cwd, resolvers.spelled(cwd), resolvers.canonical(path.resolve(cwd))];
      views = cwds.map((folder) => ({ folder, pattern: relative }));
      // Only a folder that resolves elsewhere inside the cwd adds a view: a relative rule never reaches outside the cwd.
      if (behavior !== 'allow' && folder !== '') {
        views.push(...[resolvers.spelled(linked!), resolvers.canonical(linked!)]
          .filter((resolved, index) => { const inside = under(cwds[index + 1]!, resolved); return inside !== null && fold(inside) !== fold(folder); })
          .map((resolved) => ({ folder: resolved, pattern: rest })));
      }
    } else {
      views = [{ folder: base, pattern }, { folder: linked && resolvers.spelled(linked), pattern: rest }, { folder: linked && resolvers.canonical(linked), pattern: rest }];
    }
    const negations = anchor === 'cwd' ? carveOuts.map((carveOut) => `!${shaped(carveOut.replace(/^\.\//, ''))}`) : [];
    const compiled = views.map((view) => ({ ...view, rules: usable ? ignore({ ignorecase: windows }).add([view.pattern, ...negations]) : undefined }));
    // a deny or ask rule matches in any view, so a view repeating another's folder and pattern adds nothing
    const distinct = [...new Map(compiled.map((view) => [`${view.folder}\0${view.pattern}`, view])).values()];
    const covers = ({ folder, pattern: glob, rules }: (typeof compiled)[number], target: string): boolean => {
      const relative = under(folder, target);
      if (relative === null) return false;
      // A `:` is an NTFS stream, which can name another file or folder: it bars an allow, and deny and ask match without it.
      if (windows && behavior === 'allow' && relative.includes(':')) return false;
      // A segment keeps its first character, so the path stays one node-ignore accepts (`::1` is an IPv6 UNC host).
      const plain = windows ? relative.replace(/(?<=[^/]):[^/]*/g, '') : relative;
      // An unusable pattern is read as the path it spells, where on Windows `\` separates folders.
      if (rules === undefined) return fold(plain) === fold(windows ? glob.replace(/\\/g, '/').replace(/^\/|\/+$/g, '') : glob.replace(/^\//, ''));
      if (plain === '') return false;
      return contents ? rules.checkIgnore(`${plain}/`).ignored : rules.ignores(plain);
    };

    return ({ requested, spelled, canonical }) => {
      if (behavior === 'allow') {
        // Unresolved, the file it reaches is unknown, so no path proves it inside the cwd; a tool-wide allow rule still matches.
        if (resolvers.targetAsWritten) return false;
        if (under(resolvers.spelled(cwd), spelled) === null || under(resolvers.canonical(path.resolve(cwd)), canonical) === null) return false;
        return covers(compiled[1]!, spelled) && covers(compiled[2]!, canonical);
      }
      const targets = [...new Set([requested, spelled, canonical])];
      return distinct.some((view) => targets.some((target) => covers(view, target)));
    };
  }

  dispose(): void {
    for (const watcher of this.settingsWatchers) {
      watcher.dispose();
    }
    this.settingsWatchers = [];
  }
}
