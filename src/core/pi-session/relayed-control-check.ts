// This computer's control-file check of a tool call a remote chat relays here, judged against this computer's own layout; the
// host's gate checked the call against its layout first (docs/invariants.md "Data scopes").
import * as os from 'node:os';
import type { ControlFileBlock } from '../../shared/types/permissions';
import { englishText } from '../../shared/localized-text';
import { l } from '../l10n';
import { log } from '../logger';
import { controlFileVerdict, type ControlVerdict } from './control-file-gate';
import { formatPolicyBlockReason } from './permission-gate';

/** Why this computer refused a relayed call. */
export interface RelayedRefusal {
  /** The agent's reason, policy-worded. */
  readonly text: string;
  /** The tool card's reason line; absent when the check could not decide. */
  readonly block?: ControlFileBlock;
}

const UNCHECKED = 'This call runs on the computer that shows this chat, which could not check it for sign-in and settings files, so it was blocked.';

/**
 * The refusal of a relayed call that names a control file of this computer, or undefined when it may run. No prompt can be
 * shown here for a relayed call, so a write to an authority file, which only the user's yes runs, is refused too.
 */
export async function relayedControlRefusal(name: string, input: Record<string, unknown>, mcpReadOnly: boolean): Promise<RelayedRefusal | undefined> {
  let verdict: ControlVerdict;
  try {
    // no chat folder of this computer holds a relayed call, so a relative path it names resolves against the home folder; only
    // this computer's own definitions run a relayed call
    verdict = await controlFileVerdict(name, input, os.homedir(), { mcpReadOnly, foreign: false });
  } catch (err) {
    log('[RelayedControlCheck] %s could not be checked: %O', name, err);
    return { text: formatPolicyBlockReason(UNCHECKED) };
  }
  if (verdict === undefined) return undefined;
  if ('ask' in verdict) {
    return refusal({ kind: 'authority', reason: l('This call runs on the computer that shows this chat and would change a file there. {0} A change to such a file needs your yes, which a call from a remote host cannot ask for there, so it was blocked.', verdict.ask.reason) });
  }
  if (verdict.block === undefined) return { text: formatPolicyBlockReason(`This call runs on the computer that shows this chat. ${verdict.reason}`) };
  return refusal({ kind: verdict.block.kind, reason: l('This call runs on the computer that shows this chat. {0}', verdict.block.reason) });
}

const refusal = (block: ControlFileBlock): RelayedRefusal => ({ text: formatPolicyBlockReason(englishText(block.reason)), block });
