import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolCallEvent } from '@earendil-works/pi-coding-agent';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { HardLinkNames, HardLinkReads } from '../canonical-path';
import { credentialExclusions } from '../control-files';
import { DAMOCLES_HOME_DIR } from '../paths';
import { formatPolicyBlockReason, runPermissionGate, type GatePermissionContext } from '../pi-session/permission-gate';
import { getPiCodingAgent, initPiLoader } from '../pi-session/pi-loader';
import { ShellCancelStore } from '../pi-session/tools/shell-cancel-registry';
import { PermissionHandler } from '../permission-handler';
import { createFakePlatform, installFakePlatform } from '../../__mocks__/fake-platform';

/** The answer the credential tables give for the files of `undecided.files`, by lower-cased path. */
const tables = vi.hoisted(() => ({ files: new Set<string>(), answer: undefined as HardLinkNames | undefined }));

vi.mock('../link-index', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../link-index')>();
  const answered = (p: string): boolean => tables.answer !== undefined && tables.files.has(p.toLowerCase());
  return {
    ...actual,
    credentialLinkReads: (since?: number): HardLinkReads => {
      const reads = actual.credentialLinkReads(since);
      return {
        names: (p) => (answered(p) ? tables.answer! : reads.names(p)),
        namesLater: async (p) => (answered(p) ? tables.answer! : reads.namesLater(p)),
      };
    },
  };
});

const SSH = path.join(DAMOCLES_HOME_DIR, 'ssh');
const roots: string[] = [];
const tmp = (prefix: string): string => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(root);
  return root;
};

beforeAll(async () => {
  await initPiLoader();
});
beforeEach(() => {
  installFakePlatform();
  tables.files.clear();
  tables.answer = undefined;
});
afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

/** A project holding a file with a second name, which the credential tables answer for as `answer`. */
function projectWithPair(answer: HardLinkNames): { root: string; pair: string } {
  const root = tmp('dam-cf-undecided-');
  const pair = path.join(root, 'node_modules', 'pkg', 'index.js');
  fs.mkdirSync(path.dirname(pair), { recursive: true });
  fs.writeFileSync(pair, 'module.exports = 1;\n');
  fs.linkSync(pair, path.join(root, 'index-copy.js'));
  tables.files.add(pair.toLowerCase());
  tables.answer = answer;
  return { root, pair };
}

function gateOf(root: string): GatePermissionContext {
  const handler = new PermissionHandler(createFakePlatform(), getPiCodingAgent);
  handler.setWorkspacePath(root);
  handler.setCwd(root);
  handler.setPermissionMode('default');
  handler.setPostMessage(() => undefined);
  return { permissionHandler: handler, isPlanMode: () => false, shellCancel: new ShellCancelStore().forContext(() => undefined) };
}

let calls = 0;
const read = (file: string): ToolCallEvent => ({ type: 'tool_call', toolName: 'read', toolCallId: `u${++calls}`, input: { path: file } }) as unknown as ToolCallEvent;

describe('a file with another name whose credential folder lists no files', () => {
  it.each([
    ['lies on another computer', 'remote', `This file has another name, and Damocles cannot tell whether it is a file in ${SSH}, which holds your sign-ins: that folder lies on another computer, where Damocles does not list its files.`],
    ['holds more files than a table keeps', 'oversized', `This file has another name, and Damocles cannot tell whether it is a file in ${SSH}, which holds your sign-ins: that folder holds more files than Damocles lists.`],
  ] as const)('blocks a Read with a reason naming the folder, which %s', async (_label, cause, reason) => {
    const { root, pair } = projectWithPair({ undecided: SSH, cause });
    expect(await runPermissionGate(read(pair), gateOf(root), undefined, null, undefined, { id: 'session-u' })).toEqual({ block: true, reason: formatPolicyBlockReason(reason) });
  });

  it('is left out of a search as undecided, never as a credential', async () => {
    const { root, pair } = projectWithPair({ undecided: SSH, cause: 'remote' });
    expect(await (await credentialExclusions(root, root)).hardLinked(pair)).toBe('undecided');
  });
});
