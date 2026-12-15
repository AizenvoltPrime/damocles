// The console helper's IPC contract (console-helper.ts, console-processes.ts). It crosses as JSON, which any two Node versions
// read alike, so each creation time and window handle is a decimal string. Each side checks what the other sends.

// a console listing more processes than this is refused whole
export const MAX_CONSOLE_MEMBERS = 1024;
const MAX_ERROR_CHARS = 500;
const MAX_PID = 0xffff_ffff;
const MAX_U64 = 0xffff_ffff_ffff_ffffn;

export interface ConsoleMember {
  readonly pid: number;
  // FILETIME ticks, as OpenedProcess.created reads it
  readonly created: bigint;
}

export interface ConsoleMembers {
  // every process attached at the read but the helper, each still attached while the helper held it open
  readonly members: readonly ConsoleMember[];
  // the console's window, which names the console while its conhost runs; null for a console without one
  readonly window: bigint | null;
  // attached processes the helper could not open (another account's, or protected), which nothing ends
  readonly unopened: readonly number[];
}

// 'connecting': the process holds a console it has not connected to yet; 'none': it has no console, has ended, is not this
// account's or was created at another time
export type ConsoleRead = ConsoleMembers | 'connecting' | 'none';

export interface HelperRequest {
  readonly id: number;
  readonly pid: number;
  // the process pid must name, else the answer is 'none'
  readonly created: bigint;
}

export type HelperAnswer = { readonly id: number; readonly read: ConsoleRead } | { readonly id: number; readonly error: string };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isPid = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 0 && (value as number) <= MAX_PID;

// a positive 64-bit value written in decimal, else undefined
function positive(value: unknown): bigint | undefined {
  if (typeof value !== 'string' || !/^[1-9]\d{0,19}$/.test(value)) return undefined;
  const parsed = BigInt(value);
  return parsed <= MAX_U64 ? parsed : undefined;
}

export function encodeRequest(request: HelperRequest): unknown {
  return { id: request.id, pid: request.pid, created: String(request.created) };
}

export function parseRequest(value: unknown): HelperRequest | undefined {
  if (!isRecord(value) || !isId(value['id']) || !isPid(value['pid'])) return undefined;
  const created = positive(value['created']);
  return created === undefined ? undefined : { id: value['id'], pid: value['pid'], created };
}

export function encodeAnswer(answer: HelperAnswer): unknown {
  if ('error' in answer) return { id: answer.id, error: answer.error.slice(0, MAX_ERROR_CHARS) };
  const { read } = answer;
  if (typeof read === 'string') return { id: answer.id, read };
  return {
    id: answer.id,
    read: { members: read.members.map((member) => ({ pid: member.pid, created: String(member.created) })), window: read.window === null ? null : String(read.window), unopened: read.unopened },
  };
}

/** The helper's answer, or undefined for one outside the contract: a pid in `excluded` (the host's and the helper's) included. */
export function parseAnswer(value: unknown, excluded: ReadonlySet<number>): HelperAnswer | undefined {
  if (!isRecord(value) || !isId(value['id'])) return undefined;
  const { id } = value;
  if (typeof value['error'] === 'string') return { id, error: value['error'].slice(0, MAX_ERROR_CHARS) };
  const read = value['read'];
  if (read === 'connecting' || read === 'none') return { id, read };
  if (!isRecord(read) || !Array.isArray(read['members']) || !Array.isArray(read['unopened'])) return undefined;
  if (read['members'].length + read['unopened'].length > MAX_CONSOLE_MEMBERS) return undefined;
  const window = read['window'] === null ? null : positive(read['window']);
  if (window === undefined) return undefined;
  const seen = new Set<number>();
  const fresh = (pid: unknown): pid is number => isPid(pid) && !excluded.has(pid) && !seen.has(pid) && seen.add(pid) !== undefined;
  const members: ConsoleMember[] = [];
  for (const member of read['members']) {
    if (!isRecord(member) || !fresh(member['pid'])) return undefined;
    const created = positive(member['created']);
    if (created === undefined) return undefined;
    members.push({ pid: member['pid'], created });
  }
  const unopened: number[] = [];
  for (const pid of read['unopened']) {
    if (!fresh(pid)) return undefined;
    unopened.push(pid);
  }
  return { id, read: { members, window, unopened } };
}
