import { describe, expect, it } from 'vitest';
import { attachmentRefusal, ciChatRefusal, ciMenuRefusal, type CiChatGateDeps } from '../ci-chat-gate';
import { CI_ATTACHMENT_FEATURE } from '../../../../shared/types/chat-attachment';

const OLD = 'prod-1 runs an older Damocles that cannot take CI in a chat. Update Damocles there to add CI to its chats.';

function gate(features: Record<string, readonly string[] | undefined>): CiChatGateDeps {
  return {
    features: (authority) => features[authority],
    hostName: () => 'prod-1',
    t: (message, ...args) => message.replace(/\{(\d+)\}/g, (_, index: string) => args[Number(index)] ?? ''),
  };
}

const OLD_CORE = { 'ssh+old': ['attachments'] };
const NEW_CORE = { 'ssh+new': ['attachments', CI_ATTACHMENT_FEATURE] };
const core = (authority: string, takesCiAttachments: boolean) => ({ authority, client: { takesCiAttachments } });

describe('the CI Add to Chat gate', () => {
  it('refuses a chat whose host\'s core lacks attachments.ci, and takes one on a core that lists it or this computer\'s', () => {
    const deps = gate({ ...OLD_CORE, ...NEW_CORE });
    expect(ciChatRefusal(deps, 'ssh+old')).toBe(OLD);
    expect(ciChatRefusal(deps, 'ssh+new')).toBeUndefined();
    expect(ciChatRefusal(deps, 'local')).toBeUndefined();
  });

  it('disables the menu\'s Add to Chat for the selected chat\'s host, else for the project\'s', () => {
    const deps = gate({ ...OLD_CORE, ...NEW_CORE });
    expect(ciMenuRefusal(deps, 'ssh+old', 'local-project')).toBe(OLD);
    expect(ciMenuRefusal(deps, 'ssh+new', 'ssh+old|/repo')).toBeUndefined();
    expect(ciMenuRefusal(deps, undefined, 'ssh+old|/repo')).toBe(OLD);
    expect(ciMenuRefusal(deps, undefined, 'ssh+new|/repo')).toBeUndefined();
  });

  it('enables the menu for a host not connected yet, and the add asks the core it reaches', () => {
    const deps = gate({ 'ssh+old': undefined });
    expect(ciMenuRefusal(deps, undefined, 'ssh+old|/repo')).toBeUndefined();
    expect(attachmentRefusal(deps, { kind: 'ci' }, core('ssh+old', false))).toBe(OLD);
  });

  it('judges the add by the taking core\'s own negotiated features, never the registry\'s', () => {
    // the registry says the host takes CI, but the core the add reaches negotiated without it, and the reverse
    expect(attachmentRefusal(gate(NEW_CORE), { kind: 'ci' }, core('ssh+new', false))).toBe(OLD);
    expect(attachmentRefusal(gate(OLD_CORE), { kind: 'ci' }, core('ssh+old', true))).toBeUndefined();
  });

  it('checks only a CI attachment at the add', () => {
    const deps = gate({});
    expect(attachmentRefusal(deps, { kind: 'commit' }, core('ssh+old', false))).toBeUndefined();
    expect(attachmentRefusal(deps, { kind: 'terminal' }, core('ssh+old', false))).toBeUndefined();
    expect(attachmentRefusal(deps, { kind: 'ci' }, core('local', true))).toBeUndefined();
  });
});
