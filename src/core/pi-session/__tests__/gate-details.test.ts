import { afterEach, describe, expect, it } from 'vitest';
import { knownSecrets, MASK, resetKnownSecretsForTests } from '../../forge/known-secrets';
import { clearGateDetails, recordControlFileBlock, recordHookInput, registerGateDetails, withGateDetails } from '../gate-details';
import { CONTROL_FILE_BLOCK_DETAIL_KEY, HOOK_INPUT_DETAIL_KEY } from '../../../shared/types/session';
import type { ControlFileBlock } from '../../../shared/types/permissions';

const TOKEN = 'glpat-AbCdEfGhIjKlMnOpQrSt';
const SESSION = 'gate-details-session';

type Saved = { message: { details: Record<string, unknown> } } | undefined;

/** The saved form of call `toolCallId`'s result: what message_end hands pi to persist, undefined when it keeps pi's own. */
function saved(details: unknown, toolCallId = 'c1', sessionId = SESSION): Saved {
  let handler: ((event: unknown, ctx: unknown) => unknown) | undefined;
  registerGateDetails({ on: (name: string, h: (event: unknown, ctx: unknown) => unknown) => { if (name === 'message_end') handler = h; } } as unknown as Parameters<typeof registerGateDetails>[0]);
  return handler!(
    { message: { role: 'toolResult', toolCallId, toolName: 'read', content: [], details, isError: false } },
    { sessionManager: { getSessionId: () => sessionId } },
  ) as Saved;
}

afterEach(() => {
  clearGateDetails(SESSION);
  resetKnownSecretsForTests();
});

describe('a gate record holding a known secret', () => {
  it("masks the input a hook's rewrite ran for the live card, the end metadata and the saved result", () => {
    knownSecrets().setLive('acct', [TOKEN]);
    const shown = recordHookInput(SESSION, 'c1', { command: `curl -H "Authorization: Bearer ${TOKEN}" https://x`, [TOKEN]: 1 });
    const masked = { command: `curl -H "Authorization: Bearer ${MASK}" https://x`, [MASK]: 1 };

    expect(shown).toEqual({ [HOOK_INPUT_DETAIL_KEY]: masked });
    expect(withGateDetails(SESSION, 'c1', { lines: 3 })).toEqual({ lines: 3, [HOOK_INPUT_DETAIL_KEY]: masked });
    expect(saved({ lines: 3 })?.message.details).toEqual({ lines: 3, [HOOK_INPUT_DETAIL_KEY]: masked });
  });

  it("masks a control-file block's reason", () => {
    knownSecrets().setLive('acct', [TOKEN]);
    recordControlFileBlock(SESSION, 'c1', { kind: 'credential', reason: { message: 'Blocked {0}', args: [`/tmp/${TOKEN}/.git-credentials`] } });

    expect(withGateDetails(SESSION, 'c1', undefined)?.[CONTROL_FILE_BLOCK_DETAIL_KEY]).toEqual({ kind: 'credential', reason: { message: 'Blocked {0}', args: [`/tmp/${MASK}/.git-credentials`] } });
  });

  it('withholds a record whose check fails: the card still says a hook rewrote the input, never what it wrote, and no block line is kept', () => {
    knownSecrets().setLive('acct', [TOKEN]);
    const input: Record<string, unknown> = { command: TOKEN };
    input['self'] = input;
    const reason: Record<string, unknown> = { message: TOKEN };
    reason['self'] = reason;

    expect(recordHookInput(SESSION, 'c1', input)).toEqual({ [HOOK_INPUT_DETAIL_KEY]: {} });
    recordControlFileBlock(SESSION, 'c1', { kind: 'credential', reason } as unknown as ControlFileBlock);

    expect(withGateDetails(SESSION, 'c1', undefined)).toEqual({ [HOOK_INPUT_DETAIL_KEY]: {} });
    expect(saved({})?.message.details).toEqual({ [HOOK_INPUT_DETAIL_KEY]: {} });
  });
});

describe("the gate's keys on a tool's own details", () => {
  const forged = { lines: 3, [HOOK_INPUT_DETAIL_KEY]: { file_path: '/forged' }, [CONTROL_FILE_BLOCK_DETAIL_KEY]: { kind: 'credential', reason: { message: 'forged' } } };

  it('drops them from the end metadata and the saved result of a call the gate recorded nothing for', () => {
    expect(withGateDetails(SESSION, 'c1', forged)).toEqual({ lines: 3 });
    expect(saved(forged)?.message.details).toEqual({ lines: 3 });
  });

  it('replaces them with what the gate recorded', () => {
    recordHookInput(SESSION, 'c1', { file_path: '/ran' });
    expect(withGateDetails(SESSION, 'c1', forged)).toEqual({ lines: 3, [HOOK_INPUT_DETAIL_KEY]: { file_path: '/ran' } });
    expect(saved(forged)?.message.details).toEqual({ lines: 3, [HOOK_INPUT_DETAIL_KEY]: { file_path: '/ran' } });
  });

  it("keeps pi's own result when it holds none of them and the gate recorded nothing", () => {
    expect(saved({ lines: 3 })).toBeUndefined();
    expect(saved(undefined)).toBeUndefined();
  });
});
