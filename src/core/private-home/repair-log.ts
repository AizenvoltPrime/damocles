// The write repair's status lines as main's log, a host's Show log document and the extension's output channel keep them (OWASP
// Logging Cheat Sheet: every security event, no secret): the pids it ended, what it moved, left and reconnected, and the evidence.
import type { RepairEvidence, RepairLine } from './repair';
import type { ExposedSecret } from '../../shared/exposed-secrets';

const whoOf = (evidence: RepairEvidence): string => (evidence.whoKind === 'everyone' ? 'every account' : `${evidence.whoKind} ${evidence.whoName}${evidence.acl === 1 ? ' (ACL)' : ''}`);

/** One secret-holding entry in the log, by its path and kind, never its content. */
const secretLogText = (item: ExposedSecret): string => `${item.entry} (${item.secret}${item.provider !== undefined ? ` ${item.provider}` : ''})`;

/** What the read repair did with an entry other accounts could read: deleted it, left a config file, or could not delete it (kept). */
export function exposedLogLine(item: ExposedSecret, kept = false): string {
  if (kept) return `${secretLogText(item)} stays: it could not be deleted`;
  return item.secret === 'configTokens' ? `other accounts could read ${secretLogText(item)}, which stays` : `deleted ${secretLogText(item)}, which other accounts could read`;
}

/** The log text of one status line; undefined for a step and a failure, whose own log lines the caller writes. */
export function repairLogLine(line: RepairLine): string | undefined {
  switch (line.kind) {
    case 'stopping':
      return `stopping ${line.pids}, proved to run an installed server's Node (TERM)`;
    case 'killed':
      return `killed ${line.pids}, proved to run an installed server's Node`;
    case 'quarantine':
      return `moving the folder to ${line.path}`;
    case 'evidence':
      return `${line.evidence.entry} could be ${line.evidence.access === 'change' ? 'changed' : 'read'} by ${whoOf(line.evidence)}`;
    case 'left':
      return `left in the quarantine: ${secretLogText(line.secret)}`;
    case 'worktree': {
      const { from, to, project, branch } = line.worktree;
      const of = project === undefined ? '' : ` of ${project} (${branch === undefined ? 'detached' : `branch ${branch}`})`;
      const lock = line.cause === 'gone' ? 'no record of the user\'s names it' : line.cause === 'failed' ? 'its record locked until it names the new place' : line.cause === 'unlocked' ? `for review: ${line.cause}` : `its record locked for review: ${line.cause}`;
      return `git worktree ${from}${of} moves to ${to}, ${lock}`;
    }
    case 'moreWorktrees':
      return `${line.count} more git worktrees move, each named above`;
    case 'reconnected':
      return `reconnected the git worktree ${line.path}`;
    case 'moved':
      return 'the folder moved; making a fresh one';
    case 'deleted':
      return `deleted ${line.path}`;
    case 'quarantined':
      return `moved the folder to ${line.path}`;
    case 'absent':
      return 'no folder to move: ~/.damocles does not exist';
    case 'already':
      return 'nothing to repair: the folder is private, and nothing in it is another account\'s or open to one';
    case 'heldOpen':
      return 'another account may hold a handle that changes the permissions of the folder or its server folder until it signs out';
    case 'step':
    case 'fail':
      return undefined;
  }
}
