import type { TerminalStatus } from '../../preload/terminal-channels';
import { visibleLines } from '../../../shared/visible-text';
import type { TerminalConfirmOnKill } from '../../local-services/desktop-configuration';
import type { MessageQuestion } from '../message-dialog';
import { previewLines } from '../message-preview';
import type { KillListEntry } from './terminal-service';

export interface KillCandidate {
  readonly status: TerminalStatus;
  // main's running fact: a command line, a foreground process, '' for an unreported line, null for nothing
  readonly running: string | null;
}

/**
 * The terminals a kill must ask about, in the order given; none means kill without asking. `running` asks for those that
 * run something, `always` for every live one, `never` for none. An exited terminal never asks.
 */
export function terminalsToConfirm<T extends KillCandidate>(setting: TerminalConfirmOnKill, terminals: readonly T[]): T[] {
  if (setting === 'never') return [];
  const live = terminals.filter((terminal) => terminal.status !== 'exited');
  return setting === 'always' ? live : live.filter((terminal) => terminal.running !== null);
}

/**
 * VS Code's terminal close confirmation as one D41 question listing every terminal it kills: a preview line each, "name:
 * command" or the name of an idle one, the overflow folded into a last "and N more" line.
 */
export function killQuestion(entries: readonly KillListEntry[], t: (message: string, ...args: string[]) => string): MessageQuestion {
  const line = (entry: KillListEntry): string => (entry.command === null || entry.command === '' ? entry.name : `${entry.name}: ${entry.command}`);
  return {
    severity: 'warning',
    message: entries.length === 1 ? t('Do you want to terminate the active terminal session?') : t('Do you want to terminate the {0} active terminal sessions?', String(entries.length)),
    detail: entries.length === 1 ? t('Its shell and anything running in it stop.') : t('Their shells and anything running in them stop.'),
    preview: previewLines(entries.map(line), t),
    actions: [t('Terminate')],
    cancelLabel: t('Cancel'),
    defaultAction: 0,
  };
}

/**
 * End terminal host's question (the host card's action on a terminal host that does not answer): the terminals it ends, each
 * by its daemon's title shown with its hidden characters, the overflow folded into a last "and N more" line.
 */
export function endTerminalHostQuestion(host: string, titles: readonly string[], t: (message: string, ...args: string[]) => string): MessageQuestion {
  return {
    severity: 'danger',
    message: t('End the terminal host on {0}?', host),
    detail: titles.length === 1 ? t('The terminal host is not responding. This terminal ends, and what runs in it stops.') : t('The terminal host is not responding. These {0} terminals end, and what runs in them stops.', String(titles.length)),
    preview: previewLines(titles.map((title) => visibleLines(t('Terminal: {0}', title))), t),
    actions: [t('End terminal host')],
    cancelLabel: t('Cancel'),
  };
}
