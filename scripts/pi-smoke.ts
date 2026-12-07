// Phase 0 foundation smoke test (US-001 / blockers B2 + B3), run in real Node — the same
// runtime the VS Code extension host uses. No auth or network required.
//
//   B2 — every pi subpath the extension (and pi's own loader) resolves must be reachable from
//        the installed node_modules, including the `@earendil-works/pi-ai/oauth` subpath.
//   B3 — a Damocles-owned agent dir seeded with `compaction.enabled=false` must yield a session
//        whose auto-compaction is OFF, both from the seed and after the runtime toggle. B3 also pins
//        the live-session surfaces and pi internals Damocles installs onto, reads off or calls, since
//        a rename in pi clears the typecheck and surfaces nowhere else.
//
// Exits non-zero on any failure.

import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Credential, CredentialStore } from '@earendil-works/pi-ai';

let failures = 0;
const ok = (msg: string): void => console.log(`  PASS  ${msg}`);
const bad = (msg: string): void => {
  failures++;
  console.error(`  FAIL  ${msg}`);
};
function assert(cond: boolean, msg: string): void {
  if (cond) ok(msg);
  else bad(msg);
}
const errorText = (err: unknown): string => (err instanceof Error ? (err.stack ?? err.message) : String(err));

const SUBPATHS = [
  '@earendil-works/pi-coding-agent',
  '@earendil-works/pi-agent-core',
  '@earendil-works/pi-ai',
  '@earendil-works/pi-ai/oauth',
  '@earendil-works/pi-tui',
  '@earendil-works/pi-mcp',
  '@earendil-works/pi-mcp/oauth',
  'jiti',
  'typebox',
];

console.log('\n== B2: subpath resolution (import.meta.resolve) ==');
for (const spec of SUBPATHS) {
  try {
    const resolved = import.meta.resolve(spec);
    assert(typeof resolved === 'string' && resolved.length > 0, `resolve ${spec}`);
  } catch (err) {
    bad(`resolve ${spec} — ${err instanceof Error ? err.message : String(err)}`);
  }
}

console.log('\n== B2: dynamic import + expected exports ==');
let pi: typeof import('@earendil-works/pi-coding-agent') | undefined;
try {
  pi = await import('@earendil-works/pi-coding-agent');
  const expected = [
    'createAgentSessionServices',
    'createAgentSessionFromServices',
    'createAgentSession',
    'SessionManager',
    'SettingsManager',
    'ModelRuntime',
    'defineTool',
    'VERSION',
    'getShellConfig',
    'SHELL_COMMAND_ENV_VAR',
  ] as const;
  for (const name of expected) {
    assert(pi[name] !== undefined, `pi exports ${name}`);
  }
  // Damocles's memory sub-calls run through ModelRuntime.completeSimple (pi-runtime.ts). Assert the
  // method exists on the prototype — this fails loudly the moment a future pi release renames or
  // removes it, the tripwire to re-map structured completions.
  assert(typeof pi.ModelRuntime?.prototype?.completeSimple === 'function', 'ModelRuntime.prototype.completeSimple (function)');
  // Classifier, image generation and the ChatGPT sign-in device id are reached the same way.
  for (const method of ['classify', 'generateImages', 'getModelsOfType'] as const) {
    assert(typeof pi.ModelRuntime?.prototype?.[method] === 'function', `ModelRuntime.prototype.${method} (function)`);
  }
  assert(typeof pi.SettingsManager?.prototype?.getOrCreateDeviceId === 'function', 'SettingsManager.prototype.getOrCreateDeviceId (function)');
  console.log(`  info  pi-coding-agent VERSION = ${pi.VERSION}`);
} catch (err) {
  bad(`import @earendil-works/pi-coding-agent — ${errorText(err)}`);
}

try {
  const ai = await import('@earendil-works/pi-ai');
  assert(typeof ai === 'object' && ai !== null, 'import @earendil-works/pi-ai');
  const oauth = await import('@earendil-works/pi-ai/oauth');
  assert(typeof oauth === 'object' && oauth !== null, 'import @earendil-works/pi-ai/oauth');
} catch (err) {
  bad(`import pi-ai / pi-ai/oauth — ${errorText(err)}`);
}

try {
  // MCP's connect path reads these values off the dynamically imported bundle (`server-manager.ts`).
  const mcp = await import('@earendil-works/pi-mcp');
  const expected = [
    'McpClient',
    'PipeTransport',
    'StreamableHttpTransport',
    'McpError',
    'McpTimeoutError',
    'McpInitializeRejectedError',
    'McpAuthRequiredError',
    'McpSessionExpiredError',
    'STATELESS_PROTOCOL_VERSION',
  ] as const;
  for (const name of expected) {
    assert(mcp[name] !== undefined, `pi-mcp exports ${name}`);
  }
  assert(typeof mcp.McpClient.prototype.listen === 'function', 'McpClient.prototype.listen (function)');
} catch (err) {
  bad(`import @earendil-works/pi-mcp — ${errorText(err)}`);
}

console.log('\n== B3: Damocles-owned agent dir disables auto-compaction ==');
if (pi) {
  const agentDir = join(tmpdir(), `damocles-pi-smoke-${process.pid}`);
  const cwd = join(agentDir, 'workspace');
  try {
    mkdirSync(join(agentDir, 'extensions'), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(
      join(agentDir, 'settings.json'),
      JSON.stringify({ compaction: { enabled: false }, images: { blockImages: false } }, null, 2),
    );

    const services = await pi.createAgentSessionServices({ cwd, agentDir });
    assert(!!services?.settingsManager, 'createAgentSessionServices produced services');
    assert(
      services.settingsManager.getCompactionEnabled() === false,
      'seeded settings.json → getCompactionEnabled() === false',
    );

    const sessionManager = pi.SessionManager.inMemory();
    const { session } = await pi.createAgentSessionFromServices({ services, sessionManager });
    assert(session.autoCompactionEnabled === false, 'session.autoCompactionEnabled === false (from seed)');
    session.setAutoCompactionEnabled(false);
    assert(session.autoCompactionEnabled === false, 'session.autoCompactionEnabled === false (after toggle)');

    // The runtime surfaces the extension installs onto, reads off or calls on a live session. A rename in
    // pi passes the typecheck (the Agent field is optional, the underscored members are private) and
    // shows up only here.
    // Must be callable, not merely present: `installTurnDecider` captures it as the prior hook, so pi
    // dropping its constructor-time install would silently unhook checkpointing.
    assert(typeof session.agent.finishTurn === 'function', 'session.agent.finishTurn is a function');
    assert(typeof session.agent.peekQueuedMessages === 'function', 'session.agent.peekQueuedMessages is a function');
    assert(typeof sessionManager.appendContextEdit === 'function', 'sessionManager.appendContextEdit is a function');
    // A lost session lease replaces it with a no-op, so it must stay the manager's only file writer.
    assert(typeof sessionManager._persist === 'function', 'sessionManager._persist is a function');
    assert(typeof session['_runBeforeSettleBoundary'] === 'function', 'session._runBeforeSettleBoundary is a function');
    assert(typeof session.extensionRunner?.hasHandlers === 'function', 'session.extensionRunner.hasHandlers is a function');
    assert(typeof session.setActiveToolsByName === 'function', 'session.setActiveToolsByName is a function');
    assert(typeof session.sendUserMessage === 'function', 'session.sendUserMessage is a function');
    // `steer()` reports how it took the input; with no input handler loaded it queues.
    const steered = await session.steer('pi-smoke steer');
    assert(steered === 'queued', `session.steer resolves 'queued' (got ${String(steered)})`);
    session.clearQueue();
    session.dispose();
  } catch (err) {
    bad(`B3 integration — ${errorText(err)}`);
  } finally {
    try {
      rmSync(agentDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
} else {
  bad('B3 skipped — pi failed to import');
}

// The token broker (src/core/pi-session/credential-broker.ts) relies on pi resolving a stored OAuth credential without
// `modify` while it is valid, and calling `modify` (never refreshing itself) once it expires within pi's 5 minutes.
console.log('\n== B4: broker credential store pin ==');
if (pi) {
  try {
    const now = Date.now();
    const stored: Record<string, Credential> = { anthropic: { type: 'oauth', access: 'valid-token', refresh: '', expires: now + 60 * 60 * 1000 } };
    const modified: string[] = [];
    const store: CredentialStore = {
      read: async (id) => stored[id],
      list: async () => Object.entries(stored).map(([providerId, c]) => ({ providerId, type: c.type })),
      modify: async (id) => {
        modified.push(id);
        const fresh: Credential = { type: 'oauth', access: 'fresh-token', refresh: '', expires: Date.now() + 60 * 60 * 1000 };
        stored[id] = fresh;
        return fresh;
      },
      delete: async () => {
        throw new Error('delete refused');
      },
    };
    const runtime = await pi.ModelRuntime.create({ credentials: store, modelsPath: null, refreshOnCreate: false });
    const valid = await runtime.getAuth('anthropic');
    assert(valid?.auth.apiKey === 'valid-token' && modified.length === 0, 'an empty-refresh credential with a future expiry resolves without modify');
    stored.anthropic = { type: 'oauth', access: 'expiring-token', refresh: '', expires: now + 60 * 1000 };
    const refreshed = await runtime.getAuth('anthropic');
    assert(modified.join() === 'anthropic' && refreshed?.auth.apiKey === 'fresh-token', 'an expiring credential goes through modify, whose answer is used');
  } catch (err) {
    bad(`B4 broker pin — ${errorText(err)}`);
  }
} else {
  bad('B4 skipped — pi failed to import');
}

console.log(`\n${failures === 0 ? 'pi-smoke: ALL PASS' : `pi-smoke: ${failures} FAILURE(S)`}\n`);
process.exit(failures === 0 ? 0 : 1);
