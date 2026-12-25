// What the runs of one repair of a ~/.damocles did so far, which the result after a Try again still tells: a later run finds the
// folder private, moved away or marked, and names none of it (docs/invariants.md, "What a repair did outlives its Try again").
import { addSecret } from './privatize';
import { repairOutcome, type RepairEvidence, type RepairMove } from './repair';
import type { SecretEntry } from '../damocles-secrets';
import type { ExposedSecret } from '../../shared/exposed-secrets';

export interface RepairHistory extends Partial<RepairMove> {
  // deleted because other accounts could read them, or configTokens, which stay
  readonly exposed?: readonly ExposedSecret[];
  readonly kept?: readonly ExposedSecret[];
  readonly heldOpen?: true;
  // the latest stage found nothing to repair, and no run moved the folder
  readonly already?: true;
  // the move a run had named when it was cut off, so the folder may have moved unseen
  readonly planned?: RepairMove;
}

const MARKER = /[\\/]server[\\/]repair-pending$/;
const names = (items: readonly ExposedSecret[] | undefined, { entry }: ExposedSecret): boolean => items?.some((item) => item.entry === entry) === true;

function moveOf({ quarantine, left, worktrees, moreWorktrees }: Partial<RepairMove>): RepairMove | undefined {
  if (quarantine === undefined) return undefined;
  return { quarantine, left: left ?? [], ...(worktrees !== undefined ? { worktrees } : {}), ...(moreWorktrees !== undefined ? { moreWorktrees } : {}) };
}

// A fresh folder that had to move too: the first move holds the user's files, and the second one's path is in the log.
function bothMoves(first: RepairMove, second: RepairMove): RepairMove {
  const left = [...first.left];
  for (const item of second.left) addSecret(left, item);
  const worktrees = [...(first.worktrees ?? []), ...(second.worktrees ?? [])];
  const more = (first.moreWorktrees ?? 0) + (second.moreWorktrees ?? 0);
  return { quarantine: first.quarantine, left, ...(worktrees.length > 0 ? { worktrees } : {}), ...(more > 0 ? { moreWorktrees: more } : {}) };
}

/**
 * The history with one more run in it. The first run that moved the folder keeps telling the move; a run that found the folder
 * fresh or missing (ok without a move) confirms one an earlier run had only planned. The evidence is the first that is not the
 * repair's own marker, which is all a rerun finds.
 */
export function carryRepair(earlier: RepairHistory, run: RepairHistory & { readonly ok?: boolean; readonly code?: string }): RepairHistory {
  const [before, now] = [moveOf(earlier), moveOf(run) ?? (run.ok && earlier.planned ? moveOf(earlier.planned) : undefined)];
  const move = before && now ? bothMoves(before, now) : before ?? now;
  const found = [earlier.evidence, run.evidence, run.planned?.evidence].find((evidence): evidence is RepairEvidence => evidence !== undefined && !MARKER.test(evidence.entry));
  // a read repair that ran to its end, whose success alone carries exposed, names what stays of every run before it; another run names
  // only what it came to
  const whole = run.code === 'notDeleted' || (run.ok === true && run.exposed !== undefined);
  const earlierKept = earlier.kept ?? [];
  // a folder of secrets named for the rest of those in it, which the later run may name one by one
  const forRest = ({ entry }: ExposedSecret): boolean => earlierKept.some((item) => item.entry.startsWith(`${entry}/`));
  const stayed = earlierKept.filter((item) => (whole ? names(run.kept, item) : !names(run.exposed, item)));
  const gone = earlierKept.filter((item) => names(run.exposed, item) || (whole && !names(run.kept, item) && !forRest(item)));
  const kept: ExposedSecret[] = [];
  // what stayed moved with the folder, whose left names it, or the folder it is in for the rest there; one it does not, as a sign-in
  // file emptied since, was readable all the same
  if (now === undefined) for (const item of [...(run.kept ?? []), ...stayed]) addSecret(kept, item);
  else gone.push(...stayed.filter(({ entry }) => !now.left.some((item) => entry === item.entry || entry.startsWith(`${item.entry}/`))));
  // those kept until this run come first, whose stage no longer reads the providers of a sign-in file and names the file alone
  const exposed: ExposedSecret[] = [];
  for (const item of [...(earlier.exposed ?? []), ...gone, ...(run.exposed ?? []).filter((item) => item.provider !== undefined || !names(gone, item))]) if (!names(kept, item)) addSecret(exposed, item);
  const planned = move === undefined ? run.planned ?? earlier.planned : undefined;
  return {
    ...move,
    ...(exposed.length > 0 ? { exposed } : {}),
    ...(kept.length > 0 ? { kept } : {}),
    ...(earlier.heldOpen || run.heldOpen ? { heldOpen: true as const } : {}),
    ...(found !== undefined ? { evidence: found } : {}),
    ...(run.already && move === undefined ? { already: true as const } : {}),
    ...(planned !== undefined ? { planned } : {}),
  };
}

/** What every result tells of it: the evidence only beside the moved folder, and no move that was only planned. */
export function toldSoFar({ already: _already, planned: _planned, evidence, ...told }: RepairHistory): Omit<RepairHistory, 'already' | 'planned'> {
  return { ...told, ...(told.quarantine !== undefined && evidence !== undefined ? { evidence } : {}) };
}

/**
 * The move a stage had named when it was cut off, whose `moved` line may be lost; undefined when it had named none, or ended by
 * itself.
 */
export function plannedMove(lines: readonly string[], os: 'posix' | 'win32', secrets: readonly SecretEntry[]): RepairMove | undefined {
  const outcome = repairOutcome([...lines, '{"kind":"moved"}'], null, os, secrets);
  const move = moveOf(outcome);
  return move && { ...move, ...(outcome.evidence !== undefined ? { evidence: outcome.evidence } : {}) };
}
