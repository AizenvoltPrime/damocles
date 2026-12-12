import * as fs from 'node:fs';
import * as path from 'node:path';
import { log } from '../logger';
import { stripBom } from '../config/bom';
import { agentConfigBases, ConfigReadRefused, configLinkPolicy, noticeRefusedConfigRead } from '../config/local-config-path';
import { currentPin } from '../client-snapshots';
import { installedPlatform } from '../platform-host';
import type { RemoteHost } from '../../platform/remote-host';

// pi rewrites auth.json in place (truncate, then one write of the whole JSON object), so a read that lands
// in between is empty or an unterminated prefix and fails to parse. Retrying briefly lets the write land.
const READ_ATTEMPTS = 5;
const RETRY_DELAY_MS = 20;

/** The last content this process parsed, per auth path; it may be older than what is on disk now. */
const lastRead = new Map<string, Record<string, unknown> | undefined>();
/** Text that still failed to parse after every retry, so a file that stays broken costs no further retry sleeps. */
const settledBadText = new Map<string, string>();
/** The failure last logged per reader, so a file that stays broken is logged once, not on every read. */
const loggedFailures = new Map<string, string>();

function errorCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : undefined;
}

// Synchronous because the settings panel's open path reads auth state synchronously.
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function parseAuth(text: string, authPath: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(stripBom(text));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(`${authPath} is not a JSON object`);
  return parsed as Record<string, unknown>;
}

/** pi's sign-in file in `agentDir`, named as pi names it (`AuthStorage`). */
export function authFilePath(agentDir: string): string {
  return path.resolve(agentDir, 'auth.json');
}

/**
 * Parse `<agentDir>/auth.json` without taking pi's lock: on Windows each lock release leaves the lock directory
 * pending deletion, which fails pi's next `mkdir` of it with EPERM, and pi's writers retry EPERM only 5 times
 * (pi-coding-agent 1.10.0 `core/auth-storage.js:14-17`, `:105-107`). Undefined when there is no file. Text that does not parse is re-read a
 * few times; if it still does not parse, returns the last content this process parsed, or throws when there
 * is none or `lastGood` is false. Throws ConfigReadRefused, after telling the user once, for a file pi's link policy refuses too.
 */
export function readAuthFile(agentDir: string, { lastGood = true }: { readonly lastGood?: boolean } = {}): Record<string, unknown> | undefined {
  const platform = installedPlatform();
  if (platform?.remote) return clientAuthFile(platform.remote);
  const authPath = authFilePath(agentDir);
  if (!configLinkPolicy(agentConfigBases(agentDir))(authPath)) {
    noticeRefusedConfigRead(authPath, platform?.notifications);
    throw new ConfigReadRefused(authPath);
  }
  for (let attempt = 1; ; attempt++) {
    let text: string;
    try {
      text = fs.readFileSync(authPath, 'utf8');
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') throw err;
      lastRead.set(authPath, undefined);
      settledBadText.delete(authPath);
      loggedFailures.clear();
      return undefined;
    }
    try {
      const parsed = parseAuth(text, authPath);
      lastRead.set(authPath, parsed);
      settledBadText.delete(authPath);
      loggedFailures.clear();
      return parsed;
    } catch (err) {
      const settled = settledBadText.get(authPath) === text;
      if (!settled && attempt < READ_ATTEMPTS) {
        sleepSync(RETRY_DELAY_MS);
        continue;
      }
      settledBadText.set(authPath, text);
      if (lastGood && lastRead.has(authPath)) return lastRead.get(authPath);
      throw err;
    }
  }
}

/**
 * A daemon's core reads no auth.json for account state (its host's holds nothing): the pinned client's clientAuth entries
 * in auth.json's shape, each provider's credential type, expiry and plan model list only.
 */
function clientAuthFile(remote: RemoteHost): Record<string, unknown> | undefined {
  const clientId = currentPin(remote).clientId;
  const auth = clientId === undefined ? undefined : remote.clients.auth(clientId);
  if (auth === undefined) return undefined;
  return Object.fromEntries(Object.entries(auth.providers).flatMap(([provider, entry]) =>
    entry.type === 'none' ? [] : [[provider, {
      type: entry.type,
      ...(entry.expires !== undefined ? { expires: entry.expires } : {}),
      ...(entry.availableModelIds !== undefined ? { availableModelIds: entry.availableModelIds } : {}),
    }]]));
}

/**
 * Logs why auth.json could not be read, by error name and code only: a JSON.parse message quotes the file's
 * text, which holds tokens. Logs again only after a successful read or a different failure.
 */
export function logAuthReadFailure(reader: string, err: unknown, consequence: string): void {
  const code = errorCode(err);
  const summary = `${err instanceof Error ? err.name : typeof err}${code !== undefined ? ` ${code}` : ''}`;
  if (loggedFailures.get(reader) === summary) return;
  loggedFailures.set(reader, summary);
  log(`[${reader}] auth.json unreadable (${summary}); ${consequence}`);
}
