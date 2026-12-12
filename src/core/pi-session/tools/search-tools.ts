import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import picomatch from 'picomatch';
import type { AgentToolResult } from '@earendil-works/pi-agent-core';
import type { FindOperations, FindToolDetails, GrepToolDetails, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { AnyToolDefinition } from './any-tool-definition';
import type { PiCodingAgentModule } from '../pi-loader';
import { credentialExclusions } from '../../control-files';
import { opensElsewhere } from '../../canonical-path';
import { ALL_IGNORE_FILES, batchLineBudget, decodeRgText, runRg, runWalkedRg, walkHost, type RgLineEvent, type RgRunEnd, type WalkStream } from '../../search-walk';

/**
 * Damocles' `grep` runs the ripgrep binary Damocles ships, and its `find` lists through the walk. pi's own
 * versions resolve `rg` and `fd` through its tools manager, which downloads them from GitHub into
 * `~/.pi/agent/bin` when they are not on PATH, and pi offers no option to name the binary.
 */
export type ResolveRgPath = () => Promise<string>;


/**
 * Per search root, whether a `Read` deny or ask rule covers a file the walk found below it, which lists no link
 * (`EvaluatorManager.readRuleFilter`); no file system call runs on the calling thread.
 */
export type ReadRuleCover = (root: string) => Promise<(file: string) => Promise<boolean>>;

/**
 * Per call, the `Read` deny and ask rules' cover (`PermissionHandler.readRuleFilter`). The gate blocks or asks for a search
 * rooted at a covered path; a search rooted above one leaves its files out.
 */
export type ReadRuleFilter = () => Promise<ReadRuleCover>;

const LEFT_OUT_NOTICE = 'Some files were left out because a Read rule in the user\'s permission settings covers them';
const OPENED_ELSEWHERE_NOTICE = 'Some files were left out because Windows programs open their names as other files or devices (a name ending in a dot or a space, or a device name such as NUL)';
const UNDECIDED_LINK_NOTICE = 'Some files with another name (a hard link) were left out because Damocles cannot tell yet whether they share their content with a file that holds the user\'s sign-ins';

/** Every parameter `runGrep` handles; a pi schema with any other fails `search-tools.test.ts`. */
export const GREP_PARAMETER_NAMES = ['pattern', 'path', 'glob', 'ignoreCase', 'literal', 'context', 'limit'] as const;

interface GrepParams {
  pattern: string;
  path?: string;
  glob?: string;
  ignoreCase?: boolean;
  literal?: boolean;
  context?: number;
  limit?: number;
}

const GREP_DEFAULT_LIMIT = 100;
/** pi's `GREP_MAX_LINE_LENGTH`, the default `truncateLine` applies; named here for the notice text. */
const GREP_MAX_LINE_LENGTH = 500;
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** Git Bash, MSYS, Cygwin and WSL drive paths in the form native Windows APIs accept. */
export function normalizeWindowsShellPath(filePath: string): string {
  if (!filePath.startsWith('/') || filePath.startsWith('//') || filePath.includes('\\')) return filePath;
  const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  if (!match) return filePath;
  const [, drive = '', rest] = match;
  return `${drive.toUpperCase()}:\\${rest?.replaceAll('/', '\\') ?? ''}`;
}

/** The text pi's file tools decode as a file: URL, through Node's URL parser. */
export const TOOL_FILE_URL: RegExp = /^file:\/\//;

/** A tool path as pi reads it before it decodes a file: URL (`TOOL_FILE_URL`): Unicode spaces as spaces, a leading `@` dropped, `~` expanded. */
export function toolPathText(input: string, stripPrefix = true): string {
  let normalized = stripPrefix ? input.replace(UNICODE_SPACES, ' ') : input;
  if (stripPrefix && normalized.startsWith('@')) normalized = normalized.slice(1);
  if (process.platform === 'win32') normalized = normalizeWindowsShellPath(normalized);
  if (normalized === '~') return homedir();
  if (normalized.startsWith('~/') || (process.platform === 'win32' && normalized.startsWith('~\\'))) {
    return path.join(homedir(), normalized.slice(2));
  }
  return normalized;
}

function normalizeToolPath(input: string, stripPrefix: boolean): string {
  const normalized = toolPathText(input, stripPrefix);
  return TOOL_FILE_URL.test(normalized) ? fileURLToPath(normalized) : normalized;
}

/** pi's `resolveToCwd` (`utils/paths.js` `resolvePath`), which its package does not export; keep the two in step. */
export function resolveToCwd(filePath: string, cwd: string): string {
  const normalized = normalizeToolPath(filePath, true);
  return path.isAbsolute(normalized) ? path.resolve(normalized) : path.resolve(normalizeToolPath(cwd, false), normalized);
}

/** The paths pi's Read tries for `resolved`, in its order (`dist/core/tools/path-utils.js`), which its package does not export; keep the two in step. */
export function readPathCandidates(resolved: string): string[] {
  const nfd = resolved.normalize('NFD');
  return [...new Set([resolved, resolved.replace(/ (AM|PM)\./gi, '\u202F$1.'), nfd, resolved.replace(/'/g, '\u2019'), nfd.replace(/'/g, '\u2019')])];
}

/** pi's `resolveReadPath`, for the evaluator's synchronous rule match over `exists` (`PathQueries.exists`); a tool resolves with `resolveReadPathAsync`. */
export function resolveReadPath(resolved: string, exists: (candidate: string) => boolean): string {
  return readPathCandidates(resolved).find((candidate) => exists(candidate)) ?? resolved;
}

/** pi's `resolveReadPathAsync`: `resolveReadPath` off the host thread, since a candidate on a share can block until SMB times out. */
export async function resolveReadPathAsync(resolved: string): Promise<string> {
  for (const candidate of readPathCandidates(resolved)) {
    if (await access(candidate).then(() => true, () => false)) return candidate;
  }
  return resolved;
}

function aborted(): Error {
  return new Error('Operation aborted');
}

// Of the files rg could not read, the ones Grep's notice names, each name cut to MAX_UNREADABLE_NAME_CHARS.
const MAX_UNREADABLE_NAMED = 5;
const MAX_UNREADABLE_NAME_CHARS = 200;

// rg's stderr line for a file it could not read: `rg: <path>: <the OS's message> (os error <n>)`.
const UNREADABLE_LINE = /^rg: (.+): [^:]*\(os error \d+\)$/;

async function runGrep(
  pi: PiCodingAgentModule,
  rgPath: string,
  cwd: string,
  params: GrepParams,
  signal: AbortSignal | undefined,
  readRules: ReadRuleCover,
  allowedHosts: () => Promise<ReadonlySet<string>>,
): Promise<{ content: Array<{ type: 'text'; text: string }>; details: GrepToolDetails | undefined }> {
  const { pattern, path: searchDir, glob, ignoreCase, literal, context, limit } = params;
  const searchPath = resolveToCwd(searchDir || '.', cwd);
  let isDirectory: boolean;
  try {
    isDirectory = (await stat(searchPath)).isDirectory();
  } catch {
    throw new Error(`Path not found: ${searchPath}`);
  }
  if (signal?.aborted) throw aborted();
  // rg would read another file, or a folder's files from another folder, under the names Node gave
  if (opensElsewhere(searchPath)) return { content: [{ type: 'text', text: `No matches found\n\n[${OPENED_ELSEWHERE_NOTICE}]` }], details: undefined };
  const root = isDirectory ? searchPath : path.dirname(searchPath);
  const credentials = await credentialExclusions(root, cwd);
  if (signal?.aborted) throw aborted();
  // A credential's matches (a hard link to one's included) are dropped with no notice, which would tell whether it matched.
  const named = isDirectory ? false : await credentials.hardLinked(searchPath);
  if (named !== false) return { content: [{ type: 'text', text: named === 'undecided' ? `No matches found\n\n[${UNDECIDED_LINK_NOTICE}]` : 'No matches found' }], details: undefined };
  const readCovers = await readRules(searchPath);
  if (signal?.aborted) throw aborted();
  // each file's Read rules are settled before its events show (`admit`), so `isCovered` stays synchronous
  const readCovered = new Map<string, boolean>();
  const settleRead = async (filePath: string): Promise<void> => {
    if (!readCovered.has(filePath)) readCovered.set(filePath, await readCovers(path.resolve(searchPath, filePath)));
  };
  const coveredFiles = new Map<string, boolean>();
  let leftOut = false;
  let openedElsewhere = false;
  let undecidedLinks = false;
  const credentialFiles = new Set<string>();
  const isCovered = (filePath: string): boolean => {
    let value = coveredFiles.get(filePath);
    if (value === undefined) {
      const absolute = path.resolve(searchPath, filePath);
      const credential = credentials.covers(path.relative(root, absolute));
      value = credential || (readCovered.get(filePath) ?? true);
      coveredFiles.set(filePath, value);
      if (credential) credentialFiles.add(filePath);
    }
    return value;
  };
  const noteLeftOut = (filePath: string): void => {
    if (!credentialFiles.has(filePath)) leftOut = true;
  };
  // Clamped as pi 1.10.0 does (`dist/core/tools/grep.js:77-78`), so String() never gives exponent notation, which rg rejects.
  const contextValue = context && context > 0 ? Math.min(Math.floor(context), Number.MAX_SAFE_INTEGER) : 0;
  const effectiveLimit = Math.max(1, Math.floor(limit ?? GREP_DEFAULT_LIMIT));
  const formatPath = (filePath: string): string => {
    if (isDirectory) {
      const relative = path.relative(searchPath, path.resolve(searchPath, filePath));
      if (relative && !relative.startsWith('..')) return relative.replace(/\\/g, '/');
    }
    return path.basename(filePath);
  };

  const flags = ['--json', '--line-number', '--color=never', '--hidden'];
  if (ignoreCase) flags.push('--ignore-case');
  if (literal) flags.push('--fixed-strings');
  if (contextValue > 0) flags.push('--context', String(contextValue));
  // rg never matches a glob starting with `./`; a leading `!` still negates.
  const globLine = glob ? glob.replace(/^(!?)(?:\.\/)+/, '$1') : undefined;

  let matchCount = 0;
  let matchLimitReached = false;
  let linesTruncated = false;
  const outputLines: string[] = [];
  // The whole output's size, a newline counted after every line; lines past the byte cap are counted, not kept.
  let outputBytes = 0;
  let outputLineCount = 0;
  const pushLine = (filePath: string, lineNumber: number, lineText: string, isMatch: boolean): void => {
    // Only the line terminator goes: a lone CR inside a line is content.
    const { text, wasTruncated } = pi.truncateLine(lineText.replace(/\r?\n?$/, ''));
    if (wasTruncated) linesTruncated = true;
    const relativePath = formatPath(filePath);
    const line = isMatch ? `${relativePath}:${lineNumber}: ${text}` : `${relativePath}-${lineNumber}- ${text}`;
    if (outputBytes - 1 <= pi.DEFAULT_MAX_BYTES) outputLines.push(line);
    outputBytes += Buffer.byteLength(line, 'utf-8') + 1;
    outputLineCount++;
  };

  // pi 1.10.0's limit window (`dist/core/tools/grep.js:139-204`): rg still sends the last allowed match's
  // trailing context, and only one more match proves that the limit cut results off. It spans rg's runs.
  let lastFile: string | undefined;
  let limitHit = false;
  let trailingContextEnd = 0;
  let done = false;
  const onEvent = (event: RgLineEvent): void => {
    if (done) return;
    const isMatch = event.type === 'match';
    if (!isMatch && event.type !== 'context') return;
    const filePath = decodeRgText(event.data?.path);
    const lineNumber = event.data?.line_number;
    if (!filePath || typeof lineNumber !== 'number') return;
    if (isCovered(filePath)) {
      if (!limitHit) noteLeftOut(filePath);
      return;
    }
    const lineText = decodeRgText(event.data?.lines);
    if (!limitHit) {
      lastFile = filePath;
      pushLine(filePath, lineNumber, lineText, isMatch);
      if (!isMatch) return;
      matchCount++;
      if (matchCount >= effectiveLimit) {
        limitHit = true;
        trailingContextEnd = lineNumber + contextValue;
      }
      return;
    }
    const inWindow = filePath === lastFile && lineNumber <= trailingContextEnd;
    // A match inside the last match's trailing context shows as context.
    if (inWindow) pushLine(filePath, lineNumber, lineText, false);
    if (isMatch) matchLimitReached = true;
    if (matchLimitReached && !(inWindow && lineNumber < trailingContextEnd)) done = true;
  };

  // rg exits 2 after a search that could not read some files, naming each on stderr: Grep keeps the matches and names those files
  const unreadableNames: string[] = [];
  const runEnded = ({ code, stderr, summary }: RgRunEnd): Error | undefined => {
    if (code === 0 || code === 1) return undefined;
    // no summary: rg searched nothing (a regex it refused), which fails Grep as it fails pi's grep
    if (code !== 2 || !summary) return new Error(stderr || `ripgrep exited with code ${code}`);
    for (const line of stderr.split(/\r?\n/)) {
      const name = UNREADABLE_LINE.exec(line)?.[1];
      if (name !== undefined) unreadableNames.push(name);
    }
    return undefined;
  };
  // a walked file is checked for a hard link to a credential before rg's events for it show
  const admit = async (filePath: string): Promise<boolean> => {
    await settleRead(filePath);
    const linked = await credentials.hardLinked(path.resolve(searchPath, filePath));
    if (linked === 'undecided') undecidedLinks = true;
    return linked === false;
  };

  const engine = { rgPath, signal, onEvent, done: () => done, runEnded };
  if (!isDirectory) {
    // rg names the file as its command line does
    await settleRead(searchPath);
    // --no-config, as in pi's grep: a RIPGREP_CONFIG_PATH file must not change what the tool's options mean; a file named on
    // rg's command line is searched whatever --glob says
    await runRg({ ...engine, args: ['--no-config', ...flags, ...(globLine ? ['--glob', globLine] : []), '--', pattern, searchPath] });
  } else {
    let walk: WalkStream | undefined;
    await runWalkedRg({
      ...engine,
      cwd: searchPath,
      flags,
      pattern,
      batches: async function* (listing) {
        walk = walkHost().walk({ root: searchPath, requireGit: true, ignore: ALL_IGNORE_FILES, gitFolders: 'skip', overrides: [...(globLine ? [globLine] : []), ...credentials.overrides], allowedHosts: await walkHosts(allowedHosts), lineBudget: Math.max(1, batchLineBudget(rgPath, flags, pattern)) }, listing);
        for await (const batch of walk) {
          const opened = batch.filter((file) => !opensElsewhere(file));
          if (opened.length < batch.length) openedElsewhere = true;
          // rg given no file searches its working folder
          if (opened.length > 0) yield opened;
        }
      },
      // once the hold would end the search or outgrow the output cap
      mustRelease: (held) => matchCount + held.matches > effectiveLimit || held.bytes > pi.DEFAULT_MAX_BYTES,
      admit,
    });
    if (!done && walk !== undefined && walk.errors.length > 0) throw new Error(walk.errors.join('\n'));
  }
  const unreadable: string[] = [];
  let unreadableMore = false;
  for (const name of unreadableNames) {
    await settleRead(name);
    if (isCovered(name)) noteLeftOut(name);
    else if (unreadableMore || !(await admit(name))) continue;
    else if (unreadable.length < MAX_UNREADABLE_NAMED) unreadable.push(formatPath(name).slice(0, MAX_UNREADABLE_NAME_CHARS));
    else unreadableMore = true;
  }
  const unreadableNotice = unreadable.length === 0 ? undefined : `ripgrep could not read ${unreadable.join(', ')}${unreadableMore ? ' and other files' : ''}`;

  if (matchCount === 0) {
    const notices = [...(unreadableNotice ? [unreadableNotice] : []), ...(leftOut ? [LEFT_OUT_NOTICE] : []), ...(openedElsewhere ? [OPENED_ELSEWHERE_NOTICE] : []), ...(undecidedLinks ? [UNDECIDED_LINK_NOTICE] : [])];
    return { content: [{ type: 'text', text: notices.length > 0 ? `No matches found\n\n[${notices.join('. ')}]` : 'No matches found' }], details: undefined };
  }

  const truncation = pi.truncateHead(outputLines.join('\n'), { maxLines: Number.MAX_SAFE_INTEGER });
  truncation.totalLines = outputLineCount;
  truncation.totalBytes = outputBytes - 1;
  let output = truncation.content;
  const details: GrepToolDetails = {};
  const notices: string[] = [];
  if (matchLimitReached) {
    notices.push(`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
    details.matchLimitReached = effectiveLimit;
  }
  if (truncation.truncated) {
    notices.push(`${pi.formatSize(pi.DEFAULT_MAX_BYTES)} limit reached`);
    details.truncation = truncation;
  }
  if (unreadableNotice) notices.push(unreadableNotice);
  if (leftOut) notices.push(LEFT_OUT_NOTICE);
  if (openedElsewhere) notices.push(OPENED_ELSEWHERE_NOTICE);
  if (undecidedLinks) notices.push(UNDECIDED_LINK_NOTICE);
  if (linesTruncated) {
    notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
    details.linesTruncated = true;
  }
  if (notices.length > 0) output += `\n\n[${notices.join('. ')}]`;
  return { content: [{ type: 'text', text: output }], details: Object.keys(details).length > 0 ? details : undefined };
}

// networkReach places a .git file's pointer only on win32, so elsewhere the chat's hosts, a realpath of its folders, are not read.
async function walkHosts(allowedHosts: () => Promise<ReadonlySet<string>>): Promise<string[]> {
  return process.platform === 'win32' ? [...(await allowedHosts())] : [];
}

/**
 * pi's `grep` (name, schema, description, renderers) with an `execute` that runs the bundled rg as pi runs its own: on a file
 * named by `path` itself, else on the files the walk process lists (`walkHost`). allowedNetworkHosts: the chat's hosts, onto which a
 * `.git` file's pointer may lead.
 */
export function createGrepTool(pi: PiCodingAgentModule, cwd: string, resolveRgPath: ResolveRgPath, readRuleFilter: ReadRuleFilter, allowedNetworkHosts: () => Promise<ReadonlySet<string>>): ToolDefinition {
  const metadata: AnyToolDefinition = pi.createGrepToolDefinition(cwd);
  return {
    ...metadata,
    execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
      if (signal?.aborted) throw aborted();
      return runGrep(pi, await resolveRgPath(), ctx?.cwd || cwd, params as GrepParams, signal, await readRuleFilter(), allowedNetworkHosts);
    },
  };
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

const toPosix = (filePath: string): string => filePath.split(path.sep).join('/');

/**
 * fd's `--glob` matching as pi's `find` drives it: smart case, dotfiles included, a leading `./` dropped, a pattern without
 * `/` matched against the name, an absolute one against the full path, and any other against the path below `searchPath`.
 * On Windows `\` is a separator, elsewhere an escape (pi 1.10.0 `dist/core/tools/find.js:155-197`).
 */
export function fdGlobMatcher(rawPattern: string, searchPath: string): (absolutePath: string) => boolean {
  const separated = (process.platform === 'win32' ? rawPattern.replaceAll('\\', '/') : rawPattern).replace(/^(?:\.\/)+/, '');
  // fd reads `(`, `)` and `|` literally, where picomatch would build a regex group from them.
  const pattern = separated.replace(/\\.|[()|]/g, (token) => (token.length === 2 ? token : `\\${token}`));
  // fd's glob dialect has no leading-`!` negation and no extglobs; `[!a]` negates a class (`posix`), and `[ab]` is only a class.
  const options = {
    dot: true,
    nocase: pattern === pattern.toLowerCase(),
    windows: false,
    nonegate: true,
    noextglob: true,
    posix: true,
    literalBrackets: false,
  };
  // makeRe, since picomatch's own matcher also accepts a name equal to the pattern text.
  if (!pattern.includes('/')) {
    const matches = picomatch.makeRe(pattern, options);
    return (absolutePath) => matches.test(path.basename(absolutePath));
  }
  // picomatch's `dir/**` also matches `dir` itself and fd's does not (pi 1.10.0 `dist/core/tools/find.js:173`).
  const matches = picomatch.makeRe(pattern.replace(/\/\*\*$/, '/**/*'), options);
  if (pattern.startsWith('/') || path.isAbsolute(pattern)) return (absolutePath) => matches.test(toPosix(absolutePath));
  return (absolutePath) => matches.test(toPosix(path.relative(searchPath, absolutePath)));
}

/**
 * Every file under `searchPath` that `pattern` matches, and every directory holding a listed file,
 * up to `limit`, directories with a trailing separator. The walk lists the files; the pattern is
 * applied here because an rg `--glob` include overrides `.gitignore`, which fd's never does. Unlike
 * fd, it reports no empty directory, no directory whose files are all ignored, and no symlink.
 */
async function listMatchingPaths(
  pattern: string,
  searchPath: string,
  options: { ignore: string[]; limit: number },
  signal: AbortSignal | undefined,
  readRules: ReadRuleCover,
  onLeftOut: (notice: string) => void,
  allowedHosts: () => Promise<ReadonlySet<string>>,
  cwd: string,
): Promise<string[]> {
  if (!(await stat(searchPath)).isDirectory()) throw new Error(`Search path is not a directory: ${searchPath}`);
  if (options.limit <= 0) return [];
  if (signal?.aborted) throw aborted();
  // a name another program opens as another file is never handed on
  if (opensElsewhere(searchPath)) {
    onLeftOut(OPENED_ELSEWHERE_NOTICE);
    return [];
  }
  // fd applies .gitignore outside a repository only with --no-require-git, and pi passes it there ('insideRepo'). pi's
  // node_modules and .git excludes match the path below the search root, so a root inside either still lists.
  // a credential below the root is never listed
  const [credentials, covered] = await Promise.all([credentialExclusions(searchPath, cwd), readRules(searchPath)]);
  if (signal?.aborted) throw aborted();
  const walk = walkHost().walk({ root: searchPath, requireGit: 'insideRepo', ignore: ALL_IGNORE_FILES, gitFolders: 'skip', overrides: [...options.ignore.map((glob) => `!${glob}`), ...credentials.overrides], allowedHosts: await walkHosts(allowedHosts) }, signal);
  const matches = fdGlobMatcher(pattern, searchPath);
  const seenDirectories = new Set<string>();
  const results: string[] = [];
  let listedAny = false;
  const add = (entry: string): void => {
    if (results.length < options.limit) results.push(entry);
  };
  listing: for await (const batch of walk) {
    listedAny = true;
    for (const listed of batch) {
      const entry = path.sep === '/' ? listed : listed.replaceAll('/', path.sep);
      if (credentials.covers(entry)) continue;
      if (opensElsewhere(entry)) {
        onLeftOut(OPENED_ELSEWHERE_NOTICE);
        continue;
      }
      const file = path.join(searchPath, entry);
      const relative = path.dirname(entry);
      if (relative !== '.') {
        let directory = searchPath;
        for (const segment of relative.split(path.sep)) {
          directory = path.join(directory, segment);
          if (seenDirectories.has(directory)) continue;
          seenDirectories.add(directory);
          if (matches(directory)) add(directory + path.sep);
        }
      }
      if (matches(file)) {
        if (await covered(file)) onLeftOut(LEFT_OUT_NOTICE);
        else add(file);
      }
      if (results.length >= options.limit) break listing;
    }
  }
  // a folder that could not be read is a partial walk; with nothing listed it is the answer
  if (!listedAny && walk.errors.length > 0) throw new Error(walk.errors.join('\n'));
  return results;
}

function walkFindOperations(
  signal: AbortSignal | undefined,
  readRules: ReadRuleCover,
  onLeftOut: (notice: string) => void,
  allowedHosts: () => Promise<ReadonlySet<string>>,
  cwd: string,
): FindOperations {
  return {
    exists,
    glob: (pattern, searchPath, options) => listMatchingPaths(pattern, searchPath, options, signal, readRules, onLeftOut, allowedHosts, cwd),
  };
}

/** pi 1.10.0's hook branch (`dist/core/tools/find.js:107`) drops the retry hint its fd branch gives (`find.js:275`); this puts it back. */
function withLimitHint(result: AgentToolResult<FindToolDetails | undefined>): AgentToolResult<FindToolDetails | undefined> {
  const limit = result.details?.resultLimitReached;
  if (limit === undefined) return result;
  const notice = `${limit} results limit reached`;
  const hinted = `${notice}. Use limit=${limit * 2} for more, or refine pattern`;
  return {
    ...result,
    content: result.content.map((block) => (block.type === 'text' ? { ...block, text: block.text.replace(notice, hinted) } : block)),
  };
}

/** pi's `find` driven through its `operations.glob` hook, built per call so the listing sees the call's abort signal. */
export function createFindTool(pi: PiCodingAgentModule, cwd: string, readRuleFilter: ReadRuleFilter, allowedNetworkHosts: () => Promise<ReadonlySet<string>>): ToolDefinition {
  const metadata: AnyToolDefinition = pi.createFindToolDefinition(cwd);
  return {
    ...metadata,
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      const leftOut = new Set<string>();
      const operations = walkFindOperations(signal, await readRuleFilter(), (notice) => { leftOut.add(notice); }, allowedNetworkHosts, ctx?.cwd || cwd);
      const find: AnyToolDefinition = pi.createFindToolDefinition(cwd, { operations });
      const result = withLimitHint(await find.execute(toolCallId, params, signal, onUpdate, ctx));
      if (leftOut.size === 0) return result;
      const notices = [LEFT_OUT_NOTICE, OPENED_ELSEWHERE_NOTICE].filter((notice) => leftOut.has(notice));
      return { ...result, content: [...result.content, { type: 'text', text: `\n\n[${notices.join('. ')}]` }] };
    },
  };
}
