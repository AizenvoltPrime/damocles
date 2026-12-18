import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication } from '@playwright/test';
import type { ChatAttachmentInput } from '../../../src/shared/types/chat-attachment';
import type { HermeticHome } from './hermetic';

// S4's default state: a draft restored after a restart whose composer is full, with what core refuses at the
// restore: an MCP resource of a server that has restarted since, an artifact deleted since, and a CI job past the cap.

const MCP_SERVER = path.join(import.meta.dirname, 'mcp-stdio-server.cjs');
// main's e2e hooks, for flushDrafts
export const DRAFT_HOOKS = { env: { DAMOCLES_E2E_HOOKS: '1' } };
export const DRAFT_TEXT = 'The refresh token is reused after expiry. Compare with auth-flow.md and the sprint board, then fix the retry in refreshSession().';

const lines = (n: number, what: string): string => Array.from({ length: n }, (_, index) => `${what} ${index + 1}`).join('\n');
const terminal = (command: string, n: number): ChatAttachmentInput => ({ kind: 'terminal', source: 'command', commandLine: command, exitCode: null, terminalTitle: 'pwsh', text: lines(n, command), omittedLines: 0 });
const ciJob = (job: string): ChatAttachmentInput => ({ kind: 'ci', provider: 'github', serverName: 'github.com', pipelineNumber: 0, job, state: 'failed', text: lines(12, job), omittedLines: 0 });

// eight attachments, the cap
const COMPOSER: readonly ChatAttachmentInput[] = [
  terminal('npm test', 38),
  terminal('git diff', 64),
  terminal('pnpm lint', 22),
  terminal('tsc', 4),
  { kind: 'commit', hash: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', subject: 'Fix retry backoff', author: 'E2E', authorDate: Date.UTC(2026, 0, 2), text: lines(10, 'diff'), omittedLines: 0 },
  ciJob('build #4170'),
  terminal('docker logs', 120),
  { kind: 'terminal', source: 'selection', commandLine: null, exitCode: null, terminalTitle: 'refresh.ts', text: lines(40, 'refresh'), omittedLines: 0 },
];

/** Before a launch: the MCP server the draft's resource names, which Re-attach binds. */
export function seedDocsServer(home: HermeticHome): void {
  fs.writeFileSync(path.join(home.damoclesDir, 'mcp.json'), JSON.stringify({ mcpServers: { 'docs-server': { command: process.execPath, args: [MCP_SERVER] } } }, null, 2));
}

export const flushDrafts = (app: ElectronApplication): Promise<void> => app.evaluate(async () => (globalThis as unknown as { __damoclesE2e: { flushDrafts(): Promise<void> } }).__damoclesE2e.flushDrafts());

/** The draft file the app saved for `chatKey`'s chat, read for its key, as its name is a hash. */
function draftFileOf(home: HermeticHome, chatKey: string): string {
  const dir = path.join(home.userData, 'drafts');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => path.join(dir, name)) : [];
  const file = files.find((each) => (JSON.parse(fs.readFileSync(each, 'utf8')) as { chatKey?: string }).chatKey === chatKey);
  if (file === undefined) throw new Error(`the app saved no draft for ${chatKey}`);
  return file;
}

/** While no app runs: the chat's saved draft gets the attachments a restart left it. */
export function seedRestoredAttachments(home: HermeticHome, chatKey: string): void {
  const file = draftFileOf(home, chatKey);
  const draft = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  const pending: ChatAttachmentInput[] = [
    { kind: 'mcpResource', server: 'docs-server', uri: 'docs://auth-flow.md', name: 'auth-flow.md', mimeType: 'text/markdown', serverId: 'ended/docs-server' },
    { kind: 'artifact', artifactId: randomUUID(), title: 'Release checklist' },
    ...COMPOSER,
    ciJob('build #4182'),
  ];
  fs.writeFileSync(file, JSON.stringify({ ...draft, pending, refused: [] }));
}
